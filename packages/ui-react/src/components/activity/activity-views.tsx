import { memo } from "react";
import { ActionCard, AgentRunCard, Button, ListRow, Receipt } from "@schlessera/brain-ui-kit";
import type { AgentRunTool, ReceiptRow, RunToolState } from "@schlessera/brain-ui-kit";
import {
  isFailureOutcome,
  type ActivityIntent,
  type ActivitySpanOutcome,
} from "@schlessera/brain-ui-sdk/protocol";
import { missedJob } from "./missed-run.js";

/**
 * The Activity surface's rows, rendered from props (S7, the `activity`
 * directory). The design's `1c` screen draws a running run as an
 * `AgentRunCard` (the tool strip is "the shortest honest answer to 'is real
 * work happening?'") and the day's history as plain `ListRow`s; `1c`/`2a`
 * draw a thing that needs you as an `ActionCard`. The containers in
 * `activity-run-list.tsx`, `activity-page.tsx` and `activity-run-detail.tsx`
 * read the store and the API; these decide how a row looks.
 */

/** A child span's outcome as the kit's tool-strip state. */
export function toolState(outcome: ActivitySpanOutcome | undefined | null): RunToolState {
  if (outcome === undefined || outcome === null) return "active";
  if (outcome === "success") return "done";
  return isFailureOutcome(outcome) ? "failed" : "idle";
}

interface LiveRunCardProps {
  name: string;
  /** The step in flight, if the run has steps at all (a plain cron job has none). */
  current: string | null;
  elapsed: string;
  tools: AgentRunTool[];
  /** The run the detail shows: announced as the current one (D52 N3). */
  selected?: boolean;
  onOpen: () => void;
}

/**
 * A running run. The kit card carries no handler of its own — the design
 * draws it as a monitor — so the row is a native button around it, named
 * for what opening it does.
 */
export const LiveRunCard = memo(function LiveRunCard(p: LiveRunCardProps) {
  return (
    <button
      // raw-button: surface — AgentRunCard itself is the full hit area
      type="button"
      onClick={p.onOpen}
      aria-label={`Open run ${p.name}`}
      aria-current={p.selected ? true : undefined}
      className="block w-full rounded-[13px] text-left transition-[filter] hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bk-focus-ring)]"
    >
      <AgentRunCard
        agent={p.name}
        state="running"
        meta={p.elapsed}
        task={p.current ? `▸ ${p.current}` : undefined}
        progress={null}
        tools={p.tools.length ? p.tools : undefined}
      />
    </button>
  );
});

interface HistoryRowProps {
  name: string;
  cron: boolean;
  /** The run's outcome, or null while unknown. */
  outcome: ActivitySpanOutcome | null;
  /** Cost, duration and when — already formatted, joined with a middle dot. */
  meta: string;
  /** The run the detail shows: announced as the current one (D52 N3). */
  selected?: boolean;
  onOpen: () => void;
}

export const HistoryRow = memo(function HistoryRow(p: HistoryRowProps) {
  const failed = isFailureOutcome(p.outcome);
  return (
    <ListRow
      variant="plain"
      icon={p.cron ? "repeat" : "agent"}
      iconTone={failed ? "red" : "neutral"}
      title={p.name}
      subtitle={p.outcome && p.outcome !== "success" ? p.outcome : undefined}
      subMono
      value={p.meta}
      valueTone={failed ? "red" : "neutral"}
      selected={p.selected}
      onClick={p.onOpen}
    />
  );
});

/** When an intent happened: a failing job's latest failure (#5699), else when it was raised. */
export function intentWhen(intent: Pick<ActivityIntent, "createdAt" | "lastFailedAt">): number {
  return intent.lastFailedAt ?? intent.createdAt;
}

interface IntentCardProps {
  intent: ActivityIntent;
  /** When it was raised, already formatted. */
  when: string;
  onOpen: () => void;
  onDismiss: () => void;
  /** Print `d` on Dismiss: the list binds it while the card holds focus (D36). */
  keyHint?: boolean;
}

const INTENT_LABEL: Record<ActivityIntent["kind"], string> = {
  failure: "Failed",
  stuck: "Stuck",
  completion: "Completed",
  question: "Question",
};

/**
 * A thing that needs attention: failure, stuck, a question waiting for its
 * answer (#6495), or a completion to note. A failing scheduled job's card
 * also shows its latest error tail (#5699), which the push never carries.
 * A missed job's item is a `failure` on the wire, but nothing ran and failed,
 * so its tag gives it its own label, icon and dot, and no error (#6408).
 */
export const IntentCard = memo(function IntentCard(p: IntentCardProps) {
  const kind = p.intent.kind;
  const missed = missedJob(p.intent.tag) !== null;
  const lastError = kind === "failure" && !missed ? p.intent.lastError : undefined;
  return (
    <ActionCard
      kind={kind === "failure" ? "dead-letter" : "fyi"}
      icon={missed || kind === "stuck" ? "deadline" : kind === "question" ? "ask" : undefined}
      kindLabel={missed ? "Missed" : (INTENT_LABEL[kind] ?? "Completed")}
      title={p.intent.title}
      body={p.intent.body || undefined}
      footMeta={p.when}
      footDot={
        missed || kind === "stuck" || kind === "question"
          ? "amber"
          : kind === "failure"
            ? "red"
            : "teal"
      }
      footPulse={kind === "stuck"}
      chevron={false}
      onClick={p.onOpen}
    >
      {lastError ? (
        <pre
          aria-label="Latest error"
          className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-destructive-fill/10 p-2 font-[family-name:var(--font-mono)] text-[11px] leading-relaxed text-destructive"
        >
          {lastError}
        </pre>
      ) : null}
      <div className="mt-2 flex justify-end" onClick={(e) => e.stopPropagation()}>
        <Button
          label={p.keyHint ? "Dismiss · d" : "Dismiss"}
          tone="quiet"
          size="sm"
          block={false}
          onClick={p.onDismiss}
        />
      </div>
    </ActionCard>
  );
});

interface RunRollupReceiptProps {
  origin: string;
  outcome: ActivitySpanOutcome | null;
  when: string;
  duration: string | null;
  listCost: string;
  effectiveCost: string;
  billing: string | null;
  estimated: boolean;
  usage: string | null;
  failureReason: string | null;
}

/** The rollup header of a run's detail: machine facts, key/value, as a `Receipt`. */
export function RunRollupReceipt(p: RunRollupReceiptProps) {
  const failed = isFailureOutcome(p.outcome);
  const rows: ReceiptRow[] = [
    { k: "origin", v: p.origin },
    ...(p.outcome
      ? [{ k: "outcome", v: p.outcome, tone: failed ? ("red" as const) : ("teal" as const) }]
      : []),
    { k: "started", v: p.when },
    ...(p.duration ? [{ k: "took", v: p.duration }] : []),
    { k: "list", v: p.listCost },
    {
      k: "effective",
      v: `${p.effectiveCost}${p.billing ? ` · ${p.billing}` : ""}${p.estimated ? " · ~ estimated rates" : ""}`,
    },
    ...(p.usage ? [{ k: "usage", v: p.usage }] : []),
  ];
  return (
    <div className="mb-2">
      <Receipt
        title="This run"
        titleIcon="ledger"
        titleTone={failed ? "red" : "teal"}
        rows={rows}
        footnote={p.failureReason ?? undefined}
        footIcon={p.failureReason ? "failed" : undefined}
        footTone={p.failureReason ? "red" : undefined}
        keyWidth={66}
      />
    </div>
  );
}
