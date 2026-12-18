/**
 * Shared Gmail visibility, paging and projections for host tools and the
 * standalone CLI.
 *
 * Every result is held to `GMAIL_RESULT_CHARS` (#6012), JSON-encoded with its
 * envelope as the model receives it, or as the surface prints it where it
 * measures otherwise (the CLI, #6039). A thread is read in pages: its listing
 * (`get_thread`, `MINIMAL`: each message's id, label ids, sender and Date
 * header, without bodies) decides its visibility and lists every message, then
 * the page's messages are read one at a time (`get_message`, `FULL_CONTENT`)
 * for as long as whole messages fit. A message's body that does not fit is cut, and its rest is
 * read by a message read from `next_body_offset`, which reaches back
 * `GMAIL_BODY_OVERLAP_CHARS` into the slice before, so consecutive slices
 * overlap (review F3).
 */
import type { GoogleMcpClient } from "./client.js";
import type { McpLabel, McpMessage, McpSearchPage } from "./codecs.js";
import { isTargetIndependentFailure } from "./request.js";
import {
  contentGmailSearch,
  structuredGmailSearch,
  contentGmailDraft,
  contentGmailMessage,
  contentGmailMessageResult,
  decideGoogleCall,
  gmailLabelDirectory,
  gmailResultChars,
  gmailThreadLabelIds,
  gmailThreadPage,
  isGmailThreadId,
  isGoogleHostCursor,
  structuredGmailDraft,
  structuredGmailLabels,
  structuredGmailMessage,
  structuredGmailMessageResult,
  GMAIL_CURSOR_RESERVE,
  GMAIL_LIMITS,
  GMAIL_RESULT_CHARS,
  GMAIL_TOOL_NAMES,
  GOOGLE_NOT_FOUND_MESSAGE,
  type GmailBodyWindow,
  type GmailContentSearch,
  type GmailContentThread,
  type GmailLabelDirectory,
  type GmailMessageRefusal,
  type GmailReadInput,
  type GmailSearchInput,
  type GmailStructuredSearch,
  type GmailStructuredThread,
  type GoogleDecision,
  type GoogleDecisionFacts,
  type GoogleError,
  type GoogleOperation,
  type GooglePolicy,
} from "../index.js";

type Projected<F extends (...args: never[]) => unknown, K extends string> = {
  kind: K;
} & NonNullable<ReturnType<F>>;
export type GmailReadResult =
  | Projected<typeof structuredGmailLabels, "labels">
  | ({ kind: "thread" } & (GmailStructuredThread | GmailContentThread))
  | Projected<typeof structuredGmailMessageResult | typeof contentGmailMessageResult, "message">
  | Projected<typeof structuredGmailDraft | typeof contentGmailDraft, "draft">;
export type GmailSearchResult = { kind: "search" } & (GmailStructuredSearch | GmailContentSearch);

/**
 * How a thread read pages (#6012). The calling surface owns the cursor: it
 * resolves one to the message its page starts at (`from`) and mints one for
 * the next page's first message (`cursor`); a surface that keeps none returns
 * null, and the page then has no `next_cursor`.
 */
export interface GmailReadPaging {
  from?: string;
  cursor?: (next: string) => string | null;
}

/** A size limit (#6012), with the call that can still help, if any. */
const tooLarge = (reason: "output_too_large" | "result_budget", message: string): GoogleError => ({
  code: "too_large",
  reason,
  message,
});
/** One message over the transport's response cap: as a message read's refusal, or a thread page's entry. */
const GMAIL_MESSAGE_TOO_LARGE = tooLarge(
  "output_too_large",
  "This message is larger than Gmail's MCP server can return through this host, in either view: reading it again fails the same way. Its thread's other messages stay readable.",
);
/** A thread's listing over the transport's response cap: no page of it can be read. */
const GMAIL_THREAD_TOO_LARGE = tooLarge(
  "output_too_large",
  "This thread's list of messages is larger than Gmail's MCP server can return through this host, in either view, so it cannot be read in pages. Read its messages one at a time with target message, by the ids an earlier page of it gave in messages_listed.",
);
/** A search page over the transport's response cap. */
export const GMAIL_SEARCH_TOO_LARGE = tooLarge(
  "output_too_large",
  "This search page is larger than Gmail's MCP server can return through this host. Search again with a smaller limit.",
);
/** A message that does not fit a thread page beside the thread's listing: read alone, it may. */
const ENTRY_OVER_BUDGET = tooLarge(
  "result_budget",
  "This message does not fit a thread page beside the list of the thread's messages. Read it alone with target message and this message_id.",
);
/**
 * A message whose headers, labels and attachment list leave a result no room for one character of the body it has
 * left (#6039), while the structured view, which carries none of its text, still fits: it names that read.
 */
const BODY_WITHOUT_ROOM = tooLarge(
  "result_budget",
  "This message's headers, labels and attachment list fill one result, leaving no room for any of its body, so its body cannot be read through this host. A read with view structured returns the message without its headers and body.",
);
/**
 * A draft whose headers and labels leave a result no room for one character of its body (#6057), while the structured
 * view, which carries none of its text, still fits: a draft read takes no `body_offset`, so an empty slice of it could
 * never be continued. It names the narrower read, as a message's refusal does (#6039).
 */
const DRAFT_BODY_WITHOUT_ROOM = tooLarge(
  "result_budget",
  "This draft's headers and labels fill one result, leaving no room for any of its body, so its body cannot be read through this host. A read with view structured returns the draft without its headers and body.",
);
/** A message or draft whose labels and attachment list alone fill a result. */
const MESSAGE_OVER_BUDGET = tooLarge(
  "result_budget",
  "This message's labels and attachment list are more than one result can hold, even without its body, so it cannot be read through this host.",
);
/** A thread whose listing alone fills a page. */
const THREAD_OVER_BUDGET = tooLarge(
  "result_budget",
  "This thread lists more messages than one result can hold. Read its messages one at a time with target message.",
);
/** A search hit too large for a result on its own. */
const HIT_OVER_BUDGET = tooLarge(
  "result_budget",
  "A thread this search matched carries more labels than one result can hold. Search again with a query that leaves it out.",
);
/** A thread cursor whose message the thread no longer lists. */
const GMAIL_THREAD_CURSOR_STALE: GoogleError = {
  code: "invalid_input",
  reason: "cursor",
  message:
    "The thread no longer holds the message that cursor continues from. Read the thread again without the cursor.",
};

/**
 * The transport's refusal each size refusal made here stands for (#6073). A size refusal says what can still help in
 * its own words, so it is a copy, never the transport's refusal itself; what Google's answer showed
 * (`McpFailureFacts`) is known under the transport's, and a host finds it through this (`failedRead`).
 */
const origins = new WeakMap<GoogleError, GoogleError>();
/** `refusal`, recorded as standing for the transport's refusal `failure` is, or is itself. */
const standsFor = (refusal: GoogleError, failure: GoogleError): GoogleError => {
  origins.set(refusal, origins.get(failure) ?? failure);
  return refusal;
};
/** A transport size refusal with the message its target needs; any other failure as it came. */
const sized = (failure: GoogleError, limit: GoogleError): GoogleError =>
  failure.code === "too_large" ? standsFor({ ...limit }, failure) : failure;

/**
 * How long a result is, as the surface hands it on, measured against `GMAIL_RESULT_CHARS`: by default as the model
 * receives it (`gmailResultChars`); the CLI measures what it prints (#6039).
 */
type GmailResultMeasure = (
  tool: typeof GMAIL_TOOL_NAMES.read | typeof GMAIL_TOOL_NAMES.search,
  result: unknown,
) => number;

/**
 * The longest body window whose result fits `budget` (#6012), or null when
 * none does, not even an empty one. `build` projects the whole result with at
 * most that many body characters, JSON-escaped, and `measure` counts each of
 * them at least once. The model's measure counts each once, give or take the
 * few characters a body's flags and offsets change by, so taking off what is
 * over lands on the window. The CLI's printed form counts some up to six times
 * (#6039), so a step never goes below half the gap to the longest window known
 * to fit, and once one fits, the gap to the shortest that did not is halved
 * until no wider window fits.
 */
function fitted<T>(
  tool: typeof GMAIL_TOOL_NAMES.read,
  build: (chars: number) => T,
  budget: number,
  measure: GmailResultMeasure,
  cap: number = GMAIL_LIMITS.messageBodyChars,
): T | null {
  let best = build(0);
  const bare = measure(tool, best);
  if (bare > budget) return null;
  // `fit` fits; `over` is the shortest window known not to, or one past the longest one may be.
  let fit = 0,
    over = Math.min(cap, budget - bare) + 1,
    chars = over - 1;
  while (chars > fit) {
    const result = build(chars);
    const excess = measure(tool, result) - budget;
    if (excess <= 0) {
      fit = chars;
      best = result;
    } else over = chars;
    const middle = Math.floor((fit + over) / 2);
    chars = excess > 0 ? Math.max(chars - excess, middle) : middle;
  }
  return best;
}

const SHAPE: GoogleError = {
  code: "transport_incompatible",
  reason: "unexpected_shape",
  message: "The Google transport answered in a shape brain-kit does not read.",
};
const NOT_FOUND: GoogleError = {
  code: "not_found",
  reason: null,
  message: GOOGLE_NOT_FOUND_MESSAGE,
};
/** Use the same normalized label list for transport failures and successful result filtering. */
export const gmailHiddenLabels = (policy: GooglePolicy): readonly string[] =>
  Array.isArray(policy.gmail?.hidden_labels) ? policy.gmail.hidden_labels : [];

/**
 * A target's fetch that failed before its labels were seen. While anything is
 * hidden it reads as a miss unless the failure says nothing about the target,
 * so no answer tells a hidden target from a missing one.
 */
export function gmailFetchFailure(policy: GooglePolicy, failure: GoogleError): GoogleError {
  return failure.code === "not_found" ||
    (gmailHiddenLabels(policy).length > 0 && !isTargetIndependentFailure(failure))
    ? NOT_FOUND
    : failure;
}

/** An answer for another id: a miss while anything is hidden, else a shape the host does not read. */
export const gmailMismatch = (policy: GooglePolicy): GoogleError =>
  gmailHiddenLabels(policy).length > 0 ? NOT_FOUND : SHAPE;

/**
 * `unnamed`: told each time a read or search answers without label names because the account's label list could not
 * be read (#6121), its approval declined or held included, with the failure the list read ended with. The answer keeps
 * its shape; this is the surface's record that it named no labels. Telling it never changes the answer.
 */
export function createGmailReads(
  now: () => number = Date.now,
  labelTtl = 5 * 60_000,
  measure: GmailResultMeasure = gmailResultChars,
  unnamed?: (failure: GoogleError) => void,
) {
  const labelCache = new WeakMap<GoogleMcpClient, { at: number; labels: McpLabel[] }>();
  /** Whether a result fits the budget as the surface measures it. */
  const fits = (
    tool: typeof GMAIL_TOOL_NAMES.read | typeof GMAIL_TOOL_NAMES.search,
    result: unknown,
  ): boolean => measure(tool, result) <= GMAIL_RESULT_CHARS;
  /** A result that fits the budget as it is, or null. */
  const within = <T>(tool: typeof GMAIL_TOOL_NAMES.read, result: T): T | null =>
    fits(tool, result) ? result : null;
  /**
   * The account's label list, reused for a while; null when the policy does
   * not admit reading it (`names`) or it cannot be read, and then every name
   * is null. A list that cannot be read is told to `unnamed` (#6121).
   */
  async function labelsOf(
    transport: GoogleMcpClient,
    names: boolean,
    signal?: AbortSignal,
  ): Promise<McpLabel[] | null> {
    if (!names) return null;
    const cached = labelCache.get(transport);
    if (cached && now() - cached.at < labelTtl) return cached.labels;
    const read = await transport.execute("gmail.labels.list", {}, signal);
    if (!read.ok) {
      try {
        unnamed?.(read.error);
      } catch {
        /* A record only: it never changes the answer. */
      }
      return null;
    }
    labelCache.set(transport, { at: now(), labels: read.value.labels });
    return read.value.labels;
  }

  /** Names for label ids from the account's list, without the hidden labels; none when the list could not be read. */
  const named = (
    labels: readonly McpLabel[] | null,
    hidden: readonly string[],
  ): { labels?: GmailLabelDirectory } =>
    labels
      ? { labels: gmailLabelDirectory(labels.filter((label) => !hidden.includes(label.labelId))) }
      : {};

  /**
   * Every label id in the thread of a read target: its own labels and, when
   * `hidden_labels` is not empty, those of every message of its thread. A
   * thread whose labels cannot be established is never clean: it reads as a
   * miss, as a hidden one does.
   */
  async function targetLabels(
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    own: readonly string[],
    threadId: string | null,
    signal?: AbortSignal,
  ): Promise<string[] | GoogleError> {
    if (gmailHiddenLabels(policy).length === 0) return [...own];
    if (!isGmailThreadId(threadId)) return NOT_FOUND;
    const thread = await transport.execute(
      "gmail.thread.get",
      { threadId, messageFormat: "MINIMAL" },
      signal,
    );
    if (!thread.ok) return gmailFetchFailure(policy, thread.error);
    // An incomplete thread, or a message without label ids, leaves the labels unknown: a miss.
    const labels =
      thread.value.id === threadId && thread.value.messages.length > 0
        ? gmailThreadLabelIds(thread.value)
        : null;
    return labels === null ? NOT_FOUND : [...new Set([...own, ...labels])];
  }

  /** The final decision, once the read gave the targets' labels: anything but admitted refuses. */
  function finalDecision(
    policy: GooglePolicy,
    operation: GoogleOperation,
    input: unknown,
    facts: GoogleDecisionFacts,
    labels: string[],
  ): GoogleDecision {
    return decideGoogleCall(policy, { operation, input }, { ...facts, target_label_ids: labels });
  }

  /**
   * One page of a thread (#6012): its listing decides visibility and lists every
   * message, then its messages from `from` are read one at a time while whole
   * messages fit the result budget. The first always shows, its body cut to the
   * room the listing leaves; one too large for Gmail's server, or for any page,
   * shows as its own refusal instead, once its labels are read while anything is
   * hidden (#6039). Any other failed read fails the page.
   */
  async function threadPage(
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    input: GmailReadInput,
    decide: (labels: string[]) => GoogleError | null,
    names: boolean,
    paging: GmailReadPaging,
    signal?: AbortSignal,
  ): Promise<GmailReadResult | GoogleError> {
    const hidden = gmailHiddenLabels(policy);
    const id = input.id!;
    const [listing, labels] = await Promise.all([
      transport.execute("gmail.thread.get", { threadId: id, messageFormat: "MINIMAL" }, signal),
      labelsOf(transport, names, signal),
    ]);
    if (!listing.ok) return gmailFetchFailure(policy, sized(listing.error, GMAIL_THREAD_TOO_LARGE));
    if (listing.value.id !== id) return gmailMismatch(policy);
    // Exactly as a whole thread decided before it was read in pages: on every message's labels, before any body.
    const established =
      listing.value.messages.length > 0 ? gmailThreadLabelIds(listing.value) : null;
    if (hidden.length > 0 && established === null) return NOT_FOUND;
    const refused = decide(
      established ?? [
        ...new Set(listing.value.messages.flatMap((message) => message.labelIds ?? [])),
      ],
    );
    if (refused) return refused;
    const page = gmailThreadPage(listing.value, input.view);
    if (!page) return SHAPE;
    const context = named(labels, hidden);
    const listed = page.messages_listed.map((entry) => entry.message_id);
    const start = paging.from === undefined ? 0 : listed.indexOf(paging.from);
    if (start < 0) return { ...GMAIL_THREAD_CURSOR_STALE };
    const result = { kind: "thread" as const, ...page, next_cursor: GMAIL_CURSOR_RESERVE };
    const messages = result.messages as unknown[];
    const refusals: GmailMessageRefusal[] = result.message_refusals;
    const tool = GMAIL_TOOL_NAMES.read;
    if (!fits(tool, result)) return { ...THREAD_OVER_BUDGET };
    /**
     * A page message as read after the listing: an answer for another message, or one that gained a hidden label
     * since or shows no label ids, hides the thread too.
     */
    const unseen = (message: McpMessage, messageId: string): GoogleError | null =>
      message.id !== messageId || (message.threadId !== undefined && message.threadId !== id)
        ? gmailMismatch(policy)
        : hidden.length > 0 &&
            (!Array.isArray(message.labelIds) ||
              message.labelIds.some((label) => hidden.includes(label)))
          ? NOT_FOUND
          : null;
    let next = start;
    for (; next < listed.length; next++) {
      const messageId = listed[next]!;
      const first = messages.length + refusals.length === 0;
      // The read belongs to this thread read: Google's approval request carries it as its owner, beside the
      // message read Google is asked about (review F1).
      const read = await transport.execute(
        "gmail.message.get",
        { messageId, messageFormat: "FULL_CONTENT" },
        signal,
        undefined,
        undefined,
        "gmail.thread.get",
      );
      let entry: { message: unknown } | { refusal: GmailMessageRefusal };
      if (!read.ok) {
        if (read.error.code !== "too_large") return gmailFetchFailure(policy, read.error);
        // Too large to read, so the page never saw the labels it carries now (#6039): while anything is hidden they
        // are read alone (`MINIMAL`), as the thread read's own read, before the page names it. A hidden one hides
        // the thread, as it does when the read succeeds; labels that cannot be read are refused as a failed read's.
        if (hidden.length > 0) {
          const minimal = await transport.execute(
            "gmail.message.get",
            { messageId, messageFormat: "MINIMAL" },
            signal,
            undefined,
            undefined,
            "gmail.thread.get",
          );
          if (!minimal.ok) return gmailFetchFailure(policy, minimal.error);
          const refusal = unseen(minimal.value, messageId);
          if (refusal) return refusal;
        }
        entry = {
          refusal: { message_id: messageId, error: sized(read.error, GMAIL_MESSAGE_TOO_LARGE) },
        };
      } else {
        const message: McpMessage = read.value;
        // Read after the listing: a hidden label it gained since, or labels it no longer shows, hide the thread too.
        const refusal = unseen(message, messageId);
        if (refusal) return refusal;
        const project = (window: GmailBodyWindow) =>
          input.view === "structured"
            ? structuredGmailMessage(message, context)
            : contentGmailMessage(message, context, window);
        if (!first) entry = { message: project({}) };
        else {
          // The page's first message takes the room the listing leaves, its body cut to it.
          const shown = fitted(
            tool,
            (chars) => ({ ...result, messages: [project({ chars })] }),
            GMAIL_RESULT_CHARS,
            measure,
          );
          entry = shown
            ? { message: shown.messages[0] }
            : { refusal: { message_id: messageId, error: { ...ENTRY_OVER_BUDGET } } };
        }
        if ("message" in entry && entry.message === null) return SHAPE;
      }
      if ("message" in entry) messages.push(entry.message);
      else refusals.push(entry.refusal);
      if (!fits(tool, result)) {
        // Not even one entry fits beside the listing.
        if (first) return { ...THREAD_OVER_BUDGET };
        // Whole messages only: this one starts the next page.
        if ("message" in entry) messages.pop();
        else refusals.pop();
        break;
      }
    }
    const cursor = next < listed.length ? (paging.cursor?.(listed[next]!) ?? null) : null;
    return {
      ...result,
      next_cursor: isGoogleHostCursor(cursor) ? cursor : null,
    } as GmailReadResult;
  }

  async function read(
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    input: GmailReadInput,
    facts: GoogleDecisionFacts,
    operation: GoogleOperation,
    names: boolean,
    signal?: AbortSignal,
    paging: GmailReadPaging = {},
  ): Promise<GmailReadResult | GoogleError> {
    const hidden = gmailHiddenLabels(policy);
    const tool = GMAIL_TOOL_NAMES.read;
    if (input.target === "labels") {
      const list = await transport.execute("gmail.labels.list", {}, signal);
      if (!list.ok) return list.error;
      labelCache.set(transport, { at: now(), labels: list.value.labels });
      // The label list is the owner's configuration (ruling 5): structured, whatever the view; hidden labels are not in it.
      const all = structuredGmailLabels(
        list.value.labels.filter((label) => !hidden.includes(label.labelId)),
      );
      // As many labels as fit the result budget, in Gmail's order (#6012); the rest are counted.
      let kept = all.labels.length;
      const result = (count: number) => ({
        kind: "labels" as const,
        ...all,
        labels: all.labels.slice(0, count),
        ...(count < all.labels.length ? { labels_omitted: all.labels.length - count } : {}),
      });
      while (kept > 0 && !within(tool, result(kept))) kept--;
      return result(kept);
    }
    const decide = (labels: string[]) => {
      const decision = finalDecision(policy, operation, input, facts, labels);
      return decision.outcome === "admitted"
        ? null
        : decision.outcome === "refused"
          ? decision.error
          : {
              code: "policy_denied" as const,
              reason: "needs_card",
              message: "This read needs an approval the host cannot ask for.",
            };
    };
    const id = input.id!;
    const structured = input.view === "structured";
    if (input.target === "thread")
      return threadPage(transport, policy, input, decide, names, paging, signal);
    if (input.target === "message") {
      const [message, labels] = await Promise.all([
        transport.execute(
          "gmail.message.get",
          { messageId: id, messageFormat: "FULL_CONTENT" },
          signal,
        ),
        labelsOf(transport, names, signal),
      ]);
      if (!message.ok)
        return gmailFetchFailure(policy, sized(message.error, GMAIL_MESSAGE_TOO_LARGE));
      if (message.value.id !== id) return gmailMismatch(policy);
      const targets = await targetLabels(
        transport,
        policy,
        message.value.labelIds ?? [],
        message.value.threadId ?? null,
        signal,
      );
      if (!Array.isArray(targets)) return targets;
      const refused = decide(targets);
      if (refused) return refused;
      const context = named(labels, hidden);
      if (structured) {
        const projected = structuredGmailMessageResult(message.value, context);
        if (!projected) return SHAPE;
        return (
          within(tool, { kind: "message" as const, ...projected }) ?? { ...MESSAGE_OVER_BUDGET }
        );
      }
      const offset = input.body_offset ?? 0;
      const build = (chars: number) => {
        const projected = contentGmailMessageResult(message.value, context, { offset, chars });
        return projected ? { kind: "message" as const, ...projected } : null;
      };
      if (!build(0)) return SHAPE;
      const shown = fitted(tool, build, GMAIL_RESULT_CHARS, measure);
      // Room for none of the body it has left (#6039): a size limit, never a `next_body_offset` that stands still.
      const body = shown?.message.untrusted;
      if (shown && body && body.next_body_offset !== body.body_offset) return shown;
      const narrower = structuredGmailMessageResult(message.value, context);
      return narrower && within(tool, { kind: "message" as const, ...narrower })
        ? { ...BODY_WITHOUT_ROOM }
        : { ...MESSAGE_OVER_BUDGET };
    }
    const [draft, labels] = await Promise.all([
      transport.execute("gmail.draft.get", { draftId: id, messageFormat: "FULL_CONTENT" }, signal),
      labelsOf(transport, names, signal),
    ]);
    if (!draft.ok) return gmailFetchFailure(policy, sized(draft.error, GMAIL_MESSAGE_TOO_LARGE));
    const record = draft.value;
    if (record.id !== id) return gmailMismatch(policy);
    // A draft with no message has no labels to establish: with anything hidden, it is not shown.
    if (!record.messageId && hidden.length > 0) return NOT_FOUND;
    const targets = record.messageId
      ? await targetLabels(
          transport,
          policy,
          record.labelIds ?? [],
          record.threadId ?? null,
          signal,
        )
      : [];
    if (!Array.isArray(targets)) return targets;
    const refused = decide(targets);
    if (refused) return refused;
    const context = named(labels, hidden);
    if (structured) {
      const projected = structuredGmailDraft(record, context);
      if (!projected) return SHAPE;
      return within(tool, { kind: "draft" as const, ...projected }) ?? { ...MESSAGE_OVER_BUDGET };
    }
    const build = (chars: number) => {
      const projected = contentGmailDraft(record, context, { chars });
      return projected ? { kind: "draft" as const, ...projected } : null;
    };
    if (!build(0)) return SHAPE;
    const shown = fitted(tool, build, GMAIL_RESULT_CHARS, measure);
    // Room for none of a body it has (#6057): a size limit, never an empty slice that nothing continues.
    const body = shown?.message?.untrusted;
    if (shown && (!body || body.next_body_offset !== body.body_offset))
      return shown as GmailReadResult;
    const narrower = structuredGmailDraft(record, context);
    return narrower && within(tool, { kind: "draft" as const, ...narrower })
      ? { ...DRAFT_BODY_WITHOUT_ROOM }
      : { ...MESSAGE_OVER_BUDGET };
  }

  /**
   * Search visibility and projection; cursor ownership stays with the calling
   * surface. A page holds as many of its hits as fit the result budget
   * (#6012): `next` gets the thread ids of the hits left out, in order, and
   * mints the cursor that continues with them, then with Google's next page;
   * null when this surface keeps none, or nothing is left. A hit too large for
   * any page refuses the page.
   */
  function searchResult(
    policy: GooglePolicy,
    input: GmailSearchInput,
    page: McpSearchPage,
    labels: McpLabel[] | null,
    next: (pending: readonly string[]) => string | null,
  ): GmailSearchResult | GoogleError {
    const hidden = gmailHiddenLabels(policy);
    // Enforced on results, never on the query (plan §5): a hit whose thread carries a hidden label is absent.
    // A hit whose thread is incomplete or carries a message without label ids has unknown labels: absent too.
    const filtered =
      hidden.length === 0
        ? page
        : {
            threads: page.threads.filter((hit) => {
              const ids = hit.messages?.length ? gmailThreadLabelIds(hit) : null;
              return ids !== null && !ids.some((label) => hidden.includes(label));
            }),
          };
    const context = { ...named(labels, hidden), cursor: null };
    // Google's counts include hidden threads, on this page or another, so no page carries one while anything is hidden.
    const projected = {
      kind: "search" as const,
      ...(input.view === "structured"
        ? structuredGmailSearch(filtered, context)
        : contentGmailSearch(filtered, context)),
    };
    const threads = projected.threads as { thread_id: string }[];
    const tool = GMAIL_TOOL_NAMES.search;
    const first = (count: number) => ({
      ...projected,
      threads: threads.slice(0, count),
      next_cursor: GMAIL_CURSOR_RESERVE,
    });
    let kept = threads.length;
    while (kept > 0 && !fits(tool, first(kept))) kept--;
    if (kept === 0 && threads.length > 0) return { ...HIT_OVER_BUDGET };
    const cursor = next(threads.slice(kept).map((hit) => hit.thread_id));
    return {
      ...projected,
      threads: threads.slice(0, kept),
      next_cursor: isGoogleHostCursor(cursor) ? cursor : null,
    } as GmailSearchResult;
  }
  /**
   * The failed read a refusal this module returned stands for (#6073): the transport's refusal a size refusal or a
   * thread page's message refusal copies, else the refusal itself. Its object is what a host keyed that read's
   * facts by (`McpConnection.answered`), so a refusal names only what its own read's answer showed.
   */
  const failedRead = (refusal: GoogleError): GoogleError => origins.get(refusal) ?? refusal;
  return { read, labelsOf, targetLabels, finalDecision, searchResult, failedRead };
}
