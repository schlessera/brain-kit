import { useCallback, useState, type ReactNode } from "react";
import { Label, TextButton } from "@schlessera/brain-ui-kit";
import { HANDOFF_RETRIED_HEADING, parseHandoffText } from "@schlessera/brain-ui-sdk/protocol";
import { useChatStore } from "../../stores/chat-store.js";
import { useHandoffStore } from "../../stores/handoff-store.js";
import { useProviderStore } from "../../stores/provider-store.js";
import { useOpenSession } from "../../hooks/use-open-session.js";
import { linkifyPaths } from "./brain-markdown-links.js";

/**
 * A backend's id as a reader sees it: the first runnable profile label it
 * serves, else the first configured one that cannot run (#1090), else the id.
 */
export function useBackendName(): (backendId: string | undefined) => string {
  const available = useProviderStore((s) => s.available);
  const unavailable = useProviderStore((s) => s.unavailable);
  // A new function only when the lists change: the Sessions list memoizes its rows on it (#4892).
  return useCallback(
    (backendId: string | undefined) => {
      if (!backendId) return "another backend";
      return (
        available.find((profile) => profile.backendId === backendId)?.label ??
        unavailable.find((profile) => profile.backendId === backendId)?.label ??
        backendId
      );
    },
    [available, unavailable],
  );
}

/**
 * A handoff destination's first user message (#61), drawn as a card rather
 * than a bubble: where it came from with a way back, the reviewed summary,
 * the references it was given, and the one sentence that keeps the
 * provenance honest — this chat knows only what the card says.
 */
export function HandoffCard({
  content,
  files,
  note,
}: {
  content: string;
  files?: ReactNode;
  /** What the chat knows, when it knows more than the card: a retried message below it (#5692). */
  note?: string;
}) {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const source = useHandoffStore((s) => (sessionId ? s.from[sessionId] : undefined));
  const backendName = useBackendName();
  const openSession = useOpenSession();
  const [expanded, setExpanded] = useState(false);
  const { summary, references } = parseHandoffText(content);
  const long = summary.split("\n").length > 3 || summary.length > 280;
  const title = source?.title || "the earlier chat";

  return (
    <section
      aria-label="Handoff"
      data-handoff-card=""
      className="w-full max-w-xl rounded-xl border border-border bg-surface p-4 text-left shadow-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Label text="Handoff from" icon="history" />
          <div className="mt-1 truncate text-sm text-foreground">
            {title}
            {source?.backendId ? (
              <span className="text-muted-foreground"> · {backendName(source.backendId)}</span>
            ) : null}
          </div>
        </div>
        {source ? (
          <TextButton
            tone="link"
            label="Open"
            iconEnd="next"
            style={{ marginRight: -8, marginTop: -8, flexShrink: 0 }}
            ariaLabel={`Open source chat: ${title}`}
            onClick={() => openSession(source.sessionId)}
          />
        ) : null}
      </div>

      <div
        className={`chat-message-body mt-3 whitespace-pre-wrap text-sm leading-relaxed text-foreground ${long && !expanded ? "line-clamp-3" : ""}`}
      >
        {linkifyPaths(summary)}
      </div>
      {long ? (
        <TextButton
          tone="link"
          label={expanded ? "Show less" : "Show all"}
          style={{ marginLeft: -8 }}
          expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        />
      ) : null}

      {references.length > 0 ? (
        <ul aria-label="References" className="mt-2 flex flex-wrap gap-1.5">
          {references.map((path) => (
            <li
              key={path}
              className="rounded-md border border-border px-2 py-1 font-mono text-[11px] text-foreground"
            >
              {linkifyPaths(path)}
            </li>
          ))}
        </ul>
      ) : null}

      {/* The source's files the handoff carried (#5708): the chat can read these too. */}
      {files ? <div className="mt-2">{files}</div> : null}

      <p className="mt-3 text-xs text-muted-foreground">
        {note ??
          (files
            ? "This chat only knows what is in this card and the files attached to it."
            : "This chat only knows what is in this card.")}
      </p>
    </section>
  );
}

/**
 * A Retry-on destination's first message (#5692): the handoff part of its
 * text, when it was reviewed, and the retried request's own text. `offset` 0
 * means the request was sent alone, verbatim.
 */
export function splitRetried(
  content: string,
  offset: number,
): { handoff: string | null; request: string } {
  if (offset <= 0 || offset > content.length) return { handoff: null, request: content };
  const head = content.slice(0, offset);
  const tail = `\n\n${HANDOFF_RETRIED_HEADING}\n\n`;
  return {
    handoff: head.endsWith(tail) ? head.slice(0, -tail.length) : head,
    request: content.slice(offset),
  };
}

/** When a retried message was first sent, as it reads under it (#5692). */
export function sentAtLabel(sentAt: number): string {
  return new Date(sentAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The line under a message retried from another chat (#5692): where it came
 * from, with a way back, and when it was first sent. Never a handoff card's
 * "this chat knows only" wording: the message is the user's own.
 */
export function RetriedFrom({ sentAt }: { sentAt?: number }) {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const source = useHandoffStore((s) => (sessionId ? s.from[sessionId] : undefined));
  const backendName = useBackendName();
  const openSession = useOpenSession();
  const title = source?.title || "the earlier chat";
  return (
    <div
      data-retried-from=""
      className="mt-1 flex flex-wrap items-center justify-end gap-x-2 text-[11px] text-muted-foreground"
    >
      {source ? (
        <TextButton
          tone="link"
          label={`Retried from ${title}`}
          iconEnd="next"
          ariaLabel={`Retried from ${title}${source.backendId ? ` on ${backendName(source.backendId)}` : ""}: open`}
          onClick={() => openSession(source.sessionId)}
        />
      ) : (
        <span>Retried from {title}</span>
      )}
      {sentAt !== undefined ? <span>sent {sentAtLabel(sentAt)}</span> : null}
    </div>
  );
}

/**
 * The source's forward marker (#61): a row where the conversation was
 * continued elsewhere, linking to the new chat. The source stays usable;
 * the row keeps its place when the conversation goes on.
 */
export function HandoffMarker({
  sessionId,
  backendId,
  title,
}: {
  sessionId: string;
  backendId?: string;
  title: string | null;
}) {
  const openSession = useOpenSession();
  const backendName = useBackendName();
  const where = backendName(backendId);
  return (
    <div
      role="note"
      data-handoff-marker=""
      className="my-2 flex items-center gap-3 text-xs text-muted-foreground"
    >
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span title={title ?? undefined}>
        <TextButton
          tone="link"
          label={`Continued in a new chat on ${where}`}
          iconEnd="next"
          ariaLabel={`Continued in a new chat on ${where}: open`}
          onClick={() => openSession(sessionId)}
        />
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}
