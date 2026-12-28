import { TextButton } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot } from "../../root-context.js";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isFailureOutcome, SPAN_TOOL_NAME_PREFIX } from "@schlessera/brain-ui-sdk/protocol";
import type {
  ActivitySpan,
  ActivitySpanEvent,
  ActivitySpanOutcome,
} from "@schlessera/brain-ui-sdk/protocol";
export {
  digestCostClause,
  formatAggregateCost,
  formatEffectiveCost,
  runCostText,
} from "./cost-format.js";

import { useActivityStore, payloadEventsFor } from "../../stores/activity-store.js";
import { cn } from "../../lib/utils.js";
import { formatTokenCount } from "../../lib/format-tokens.js";
import { getToolLabel } from "../../lib/tool-names.js";
import { CopyButton } from "../chat/copy-button.js";

/**
 * THE status dot for activity spans — one outcome→color mapping so every
 * surface (timeline rows, drill-in, activity index) agrees on what a color
 * means: running pulses primary, success is accent, failures (per
 * `isFailureOutcome`) and denied are destructive, cancelled is muted.
 */
export function SpanStatusDot({
  span,
  outcome,
  running,
  className,
}: {
  span?: ActivitySpan;
  /** Alternative to `span` when only the outcome is at hand. */
  outcome?: ActivitySpanOutcome | string | null;
  running?: boolean;
  /** Size/position overrides; defaults to h-1.5 w-1.5. */
  className?: string;
}) {
  const resolved = span ? span.outcome : outcome;
  const isRunning = running ?? (span !== undefined && span.outcome === undefined);
  return (
    <span
      className={cn(
        "h-1.5 w-1.5 shrink-0 rounded-full",
        isRunning
          ? "animate-pulse bg-primary-mark"
          : resolved === "success"
            ? "bg-accent-mark"
            : isFailureOutcome(resolved) || resolved === "denied"
              ? "bg-destructive-mark"
              : "bg-muted-foreground",
        className,
      )}
    />
  );
}

/**
 * Display label for a span. Prefers the server-lifted `toolName`; root spans
 * label by kind (a turn or cron root is not a tool call); the last resort
 * un-parses the `execute_tool` naming convention for spans recorded before
 * the field existed.
 */
export function spanToolLabel(span: ActivitySpan): string {
  if (span.toolName) return getToolLabel(span.toolName);
  if (span.kind === "turn") return "Turn";
  if (span.kind === "cron") return span.jobName ?? span.name;
  return getToolLabel(
    span.name.startsWith(SPAN_TOOL_NAME_PREFIX)
      ? span.name.slice(SPAN_TOOL_NAME_PREFIX.length)
      : span.name,
  );
}

/**
 * The recorded input/output of one tool span, expanded under its row — the
 * ONE payload renderer shared by the subagent drill-in and the run detail.
 * Mounted only while expanded (collapsed rows never subscribe). A span with
 * no payload events (recorded before capture shipped) states so instead of
 * offering an empty block (AE7); a payload clipped at persist time carries
 * the wire `truncated` flag, rendered as a hint line under the block.
 */
export function SpanPayload({ spanId }: { spanId: string }) {
  const root = useBrainUiRoot();
  const events = useActivityStore(useShallow((s) => payloadEventsFor(s, spanId)));
  const span = useActivityStore((s) => s.spans[s.spanRun[spanId] ?? ""]?.[spanId]);
  const connection = useActivityStore((s) => s.connectionEpoch);
  const [attempt, retry] = useState(0);
  const [reply, setReply] = useState<{ key: string; status: "ready" | "error" }>();
  const live = !!span && span.outcome === undefined;
  const runId = span?.runId;
  const key = JSON.stringify([runId, spanId, live, connection, attempt]);
  const status = reply?.key === key ? reply.status : "loading";
  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A slim stream has no input/output notification. Poll only while
    // expanded and live, then refresh immediately on end or reconnect.
    async function read() {
      try {
        await root.stores.activity.loadSpanPayloads(spanId);
        if (cancelled) return;
        setReply({ key, status: "ready" });
        if (live) timer = setTimeout(read, 2000);
      } catch {
        if (!cancelled) setReply({ key, status: "error" });
      }
    }
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [root, spanId, runId, live, key]);
  return (
    <div className="space-y-1.5 px-2 py-1">
      {status === "error" ? (
        <TextButton label="Could not load payload. Retry" onClick={() => retry((n) => n + 1)} />
      ) : events.length === 0 ? (
        <p className="text-[11px] text-muted-foreground/60">
          {status === "loading"
            ? "Loading payload…"
            : live
              ? "Waiting for payload…"
              : "No payload recorded for this run."}
        </p>
      ) : null}
      {events.map((event) => (
        <SpanEventBlock key={`${event.spanId}:${event.eventIndex}`} event={event} />
      ))}
    </div>
  );
}

/**
 * Display label for a span event type. Known types get prose; an unknown one
 * (a span-sink producer is free to invent them) prints its own type rather
 * than being mislabelled as output.
 */
export function eventTypeLabel(eventType: string): string {
  if (eventType === "tool_input") return "Input";
  if (eventType === "tool_output") return "Output";
  if (eventType.startsWith("transcript_"))
    return `Transcript · ${eventType.slice("transcript_".length)}`;
  if (eventType === "job_output") return "Job output";
  return eventType.replace(/_/g, " ");
}

// Maps, not object literals: a stored payload is untrusted, and indexing a
// literal with "toString" or "__proto__" finds Object.prototype, not a miss.
const DECISION_TEXT = new Map([
  ["allow", "Allowed"],
  ["always_allow", "Always allowed"],
  ["deny", "Denied"],
]);
const CHANNEL_TEXT = new Map([
  ["card", "on the card"],
  ["voice", "by voice"],
]);

/**
 * An `approval_decision` event as a sentence: what was decided and, when the
 * client said, the channel it was decided on (#113) — "who said yes and how"
 * is the question the record exists to answer. A decision recorded without a
 * channel reads as the decision alone rather than guessing one. Anything
 * this does not recognise returns null and falls back to the raw block.
 */
export function readApprovalDecision(
  payload: unknown,
): { text: string; facts: string | null } | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const decision = typeof p.decision === "string" ? DECISION_TEXT.get(p.decision) : undefined;
  if (!decision) return null;
  const channel = typeof p.channel === "string" ? CHANNEL_TEXT.get(p.channel) : undefined;
  if (p.channel !== undefined && !channel) return null;
  const facts = [
    typeof p.principalId === "string" ? `principal ${p.principalId}` : null,
    p.requestKind === "command" ? "command confirmation" : null,
  ].filter(Boolean);
  return {
    text: channel ? `${decision} ${channel}` : decision,
    facts: facts.length > 0 ? facts.join(" · ") : null,
  };
}

/**
 * ONE labelled block per recorded event — the shared renderer behind the tool
 * payload expander and the run detail's narrative stream, so every event type
 * lands somewhere visible instead of only the two the expander knows.
 */
export function SpanEventBlock({ event }: { event: ActivitySpanEvent }) {
  const approval =
    event.eventType === "approval_decision" ? readApprovalDecision(event.payload) : null;
  if (approval) {
    return (
      <div>
        <div className="mb-0.5 text-[10px] uppercase text-muted-foreground/60">Approval</div>
        <p data-testid="approval-decision" className="text-[11px] text-foreground">
          {approval.text}
        </p>
        {approval.facts && <p className="text-[10px] text-muted-foreground/60">{approval.facts}</p>}
      </div>
    );
  }
  const text =
    typeof event.payload === "string" ? event.payload : JSON.stringify(event.payload, null, 2);
  return (
    <div>
      <div className="mb-0.5 text-[10px] uppercase text-muted-foreground/60">
        {eventTypeLabel(event.eventType)}
      </div>
      <div className="group/copy relative">
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background/60 p-2 pr-9 font-[family-name:var(--font-mono)] text-[11px] leading-relaxed text-muted-foreground">
          {text}
        </pre>
        <CopyButton label="Copy payload" getText={() => text} />
      </div>
      {event.truncated && (
        <p className="mt-0.5 text-[10px] italic text-muted-foreground/60">… truncated</p>
      )}
    </div>
  );
}

/**
 * A span's own token/model line, or null when the backend recorded no usage
 * for it (every tool span, and any cron root without a span-sink producer).
 * Cache reads are named separately: they are the cheap half of the bill and
 * folding them into "in" would misstate what the run actually consumed.
 */
export function formatSpanUsage(span: ActivitySpan): string | null {
  const usage = span.usage;
  if (!usage) return null;
  const parts: string[] = [];
  if (usage.model) parts.push(usage.model);
  if (usage.inputTokens) parts.push(`${formatTokenCount(usage.inputTokens)} in`);
  if (usage.outputTokens) parts.push(`${formatTokenCount(usage.outputTokens)} out`);
  if (usage.cacheReadTokens) parts.push(`${formatTokenCount(usage.cacheReadTokens)} cached`);
  if (usage.cacheCreationTokens)
    parts.push(`${formatTokenCount(usage.cacheCreationTokens)} cache write`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
