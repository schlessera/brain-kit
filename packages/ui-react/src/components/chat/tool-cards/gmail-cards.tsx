// The host Gmail tools' read results as the ui-kit Gmail components (#4210).
//
// The components are #4209's and #4653's (a draft, the account's label list,
// and who answered a failed load of the rest), used unchanged. This file maps
// payloads onto them (through `../renderers/gmail-mapping.ts`) and owns the
// one fetch they trigger: a cut message's full body from #4207's display-only
// route, only after the reader presses "Show the rest". What loads is this
// card's own state: nothing here reaches the chat store, the socket or the
// model. A load that fails reports its cause to the connection store (#5444).

import { useEffect, useRef, useState } from "react";
import {
  Callout,
  GmailLabelList,
  GmailMessage,
  GmailResultList,
  GmailThread,
  type GmailBodyDetail,
  type GmailContentMessage,
  type GmailDetailFailure,
  type GmailDetailState,
  type GmailDraft,
  type GmailRefusedMessage,
} from "@schlessera/brain-ui-kit";
import {
  GMAIL_TOOL_NAMES,
  type GmailContentMessagePayload,
  type GoogleToolError,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot, useRootStore } from "../../../root-context.js";
import type { BrainUiRoot } from "../../../root.js";
import {
  bodyFailureReport,
  fetchGmailMessageBody,
  type GmailBodyResult,
} from "../../../lib/gmail-details.js";
import {
  accountLabels,
  beginsWithRead,
  contentMessage,
  contentThread,
  detailErrorState,
  detailFailure,
  gmailDate,
  gmailDraft,
  restOfBody,
  structuredMessage,
  structuredThread,
  threadPaging,
  type DateFor,
} from "../renderers/gmail-mapping.js";

/** A search row shows the day; a message shows the day and the time. */
const dayOnly: DateFor = (iso) => gmailDate(iso, { time: false });
const withTime: DateFor = (iso) => gmailDate(iso, { time: true });

// ---------------------------------------------------------------------------
// The rest of a cut body (#4207's display-only route)
// ---------------------------------------------------------------------------

export interface BodyDetail {
  state: GmailDetailState;
  /** The text after what Brain read, once loaded. */
  rest?: string;
  restTruncated?: boolean;
  /** A failed load: who answered, and how (`detailFailure`). */
  failure?: GmailDetailFailure;
}

/**
 * What one answer shows: the rest only when the full body holds exactly the
 * text the tool result carried where it carried it, at the body's start or at
 * a slice's `body_offset` (`restOfBody`, #6057). A full body that no longer
 * holds it there reads as changed in Gmail (`beginsWithRead`); one that is no
 * more than what Brain read reads as unavailable. Nothing is spliced. A
 * failure says who answered (`detailFailure`).
 */
function settled(message: GmailContentMessagePayload, answer: GmailBodyResult): BodyDetail {
  if (!answer.ok) {
    const { code, reason } = answer.error;
    const failure = detailFailure(code, reason);
    return { state: detailErrorState(code, reason), ...(failure ? { failure } : {}) };
  }
  const shown = message.untrusted.body_text;
  const offset = message.untrusted.body_offset ?? 0;
  const rest = restOfBody(shown, answer.body, offset);
  if (rest) return { state: "loaded", rest: rest.rest, restTruncated: rest.truncated };
  return { state: beginsWithRead(shown, answer.body, offset) ? "unavailable" : "changed" };
}

/**
 * The failed loads already reported per root, by message id and report code
 * (#5444), as `reportedReadFailures` (`google-read-answered.tsx`) keeps the
 * grant list's.
 */
const reportedBodyFailures = new WeakMap<BrainUiRoot, Map<string, Set<string>>>();

/**
 * Reports a failed load's cause once per root, message and kind, the way
 * `reportReadFailure` (`google-read-answered.tsx`) reports a failed grant
 * list. A load of that message that succeeds lets each kind report again. A
 * report that threw still counts as made.
 */
function reportBodyAnswer(root: BrainUiRoot, messageId: string, answer: GmailBodyResult): void {
  const messages = reportedBodyFailures.get(root) ?? new Map<string, Set<string>>();
  reportedBodyFailures.set(root, messages);
  if (answer.ok) {
    messages.delete(messageId);
    return;
  }
  const { code, message } = bodyFailureReport(answer.error);
  const reported = messages.get(messageId) ?? new Set<string>();
  messages.set(messageId, reported);
  if (reported.has(code)) return;
  reported.add(code);
  root.stores.connection.getState().reportError(code, message);
}

/**
 * @internal One card's requests for the rest of its cut messages, exported
 * for its guard tests. `publish` is the card's own state setter, and nothing
 * else is written. Only the latest request per message may answer: an older
 * one that comes back later is dropped. `close` (the card unmounting) cancels
 * every request in flight and drops any answer still to come. `report` hears
 * each answer that is drawn, after it is drawn (#5444).
 */
export function createBodyLoader(
  publish: (messageId: string, detail: BodyDetail) => void,
  report: (messageId: string, answer: GmailBodyResult) => void = () => {},
) {
  const tickets = new Map<string, number>();
  const closed = new AbortController();
  return {
    async load(
      message: GmailContentMessagePayload,
      request: (signal: AbortSignal) => Promise<GmailBodyResult>,
    ): Promise<void> {
      if (closed.signal.aborted) return;
      const id = message.message_id;
      const ticket = (tickets.get(id) ?? 0) + 1;
      tickets.set(id, ticket);
      publish(id, { state: "loading" });
      const answer = await request(closed.signal);
      if (closed.signal.aborted || tickets.get(id) !== ticket) return;
      publish(id, settled(message, answer));
      // Guarded: a report that throws can never change what the card draws or escape the press.
      try {
        report(id, answer);
      } catch {
        /* the card already shows what happened */
      }
    },
    close: (): void => closed.abort(),
  };
}

type BodyLoader = ReturnType<typeof createBodyLoader>;

/**
 * The on-demand rest of each cut message in one card, keyed by message id.
 * Nothing is fetched until the reader presses Load; a retry repeats the
 * request. With no chat to scope the request to, a cut body offers no rest
 * at all. A slice that starts past the body's start (#6040) offers what
 * follows it, checked against the full body where the slice sits
 * (`restOfBody`, #6057). Unmounting the card cancels what is in flight.
 *
 * The details belong to the root whose loader loaded them. A new root closes
 * the old loader, which drops its answers, so the card starts again from
 * none under the new root: a request the old loader dropped is never left
 * drawn as loading.
 */
function useBodyDetails(): (message: GmailContentMessagePayload) => GmailBodyDetail | undefined {
  const root = useBrainUiRoot();
  const sessionId = useRootStore("chat", (s) => s.activeSessionId);
  const [held, setHeld] = useState<{
    root: BrainUiRoot;
    details: Readonly<Record<string, BodyDetail>>;
  }>(() => ({ root, details: {} }));
  const loader = useRef<BodyLoader | null>(null);
  useEffect(() => {
    const own = createBodyLoader(
      (id, detail) =>
        setHeld((h) => ({
          root,
          details: { ...(h.root === root ? h.details : {}), [id]: detail },
        })),
      (id, answer) => reportBodyAnswer(root, id, answer),
    );
    loader.current = own;
    return own.close;
  }, [root]);
  const details = held.root === root ? held.details : {};

  return (message) => {
    const u = message.untrusted;
    if (!u.body_truncated || !sessionId) return undefined;
    const detail = details[message.message_id] ?? { state: "idle" };
    const load = () =>
      void loader.current?.load(message, (signal) =>
        fetchGmailMessageBody(root, { sessionId, messageId: message.message_id, signal }),
      );
    return { ...detail, onLoad: load, onRetry: load };
  };
}

function withDetail(
  message: GmailContentMessagePayload,
  detailFor: ReturnType<typeof useBodyDetails>,
): GmailContentMessage {
  const detail = detailFor(message);
  return { ...contentMessage(message, withTime), ...(detail ? { detail } : {}) };
}

function ContentThread({
  messages,
  listed,
  refused,
}: {
  messages: readonly GmailContentMessagePayload[];
  listed: number | null;
  refused: readonly GmailRefusedMessage[];
}) {
  const detailFor = useBodyDetails();
  return (
    <GmailThread
      view="content"
      messages={messages.map((m) => withDetail(m, detailFor))}
      listed={listed}
      refused={refused}
    />
  );
}

function ContentMessage({ message }: { message: GmailContentMessagePayload }) {
  const detailFor = useBodyDetails();
  return <GmailMessage view="content" message={withDetail(message, detailFor)} />;
}

/** A draft in the content view: its message, when Gmail returned one, is a message's, the rest on demand included. */
function ContentDraft({
  draft,
  message,
}: {
  draft: GmailDraft;
  message: GmailContentMessagePayload | null;
}) {
  const detailFor = useBodyDetails();
  return (
    <GmailMessage
      view="content"
      draft={draft}
      message={message === null ? null : withDetail(message, detailFor)}
    />
  );
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** A tool refusal in the result's own words, as GitHub's are drawn. */
function GmailRefusal({ error }: { error: GoogleToolError }) {
  return (
    <Callout
      tone={error.code === "rate_limited" ? "gold" : "red"}
      variant="boxed"
      icon="failed"
      text={error.message}
    />
  );
}

/**
 * `brain_google_gmail_search`'s result. The page carries no query, so the
 * query is the tool call's own input.
 */
export function GmailSearchCard({
  result,
  query,
}: {
  result: GoogleToolResult;
  query: string | null;
}) {
  if (!result.ok) return <GmailRefusal error={result.error} />;
  if (result.tool !== GMAIL_TOOL_NAMES.search) return null;
  const page = result.result;
  const nextPage = page.next_cursor !== null;
  return page.view === "structured" ? (
    <GmailResultList
      view="structured"
      query={query}
      nextPage={nextPage}
      threads={page.threads.map((hit) => structuredThread(hit, dayOnly))}
    />
  ) : (
    <GmailResultList
      view="content"
      query={query}
      nextPage={nextPage}
      threads={page.threads.map((hit) => contentThread(hit, dayOnly))}
    />
  );
}

/**
 * `brain_google_gmail_read`'s result: a thread, a message or a draft in its
 * view, or the account's label list. The list is `GmailLabelList`, the
 * account's inventory, never `GmailLabels`: that is a thread's chip row, which
 * hides UNREAD, STARRED and the superstars.
 */
export function GmailReadCard({ result }: { result: GoogleToolResult }) {
  if (!result.ok) return <GmailRefusal error={result.error} />;
  if (result.tool !== GMAIL_TOOL_NAMES.read) return null;
  const read = result.result;
  switch (read.kind) {
    case "thread":
      // A page of the thread (#6040): how many it lists, and each message too large to read.
      return read.view === "structured" ? (
        <GmailThread
          view="structured"
          messages={read.messages.map((m) => structuredMessage(m, withTime))}
          {...threadPaging(read)}
        />
      ) : (
        <ContentThread messages={read.messages} {...threadPaging(read)} />
      );
    case "message":
      return read.view === "structured" ? (
        <GmailMessage view="structured" message={structuredMessage(read.message, withTime)} />
      ) : (
        <ContentMessage message={read.message} />
      );
    case "draft":
      return read.view === "structured" ? (
        <GmailMessage
          view="structured"
          draft={gmailDraft(read)}
          message={read.message === null ? null : structuredMessage(read.message, withTime)}
        />
      ) : (
        <ContentDraft draft={gmailDraft(read)} message={read.message} />
      );
    case "labels":
      return <GmailLabelList labels={accountLabels(read.labels)} />;
  }
}
