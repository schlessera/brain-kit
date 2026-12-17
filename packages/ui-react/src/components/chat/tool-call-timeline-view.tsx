import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { TextButton } from "@schlessera/brain-ui-kit";
import { ChevronDown, ChevronRight, Layers } from "../icons.js";
import { useBrainUiRoot } from "../../root-context.js";
import { awaitsDecision, useChatStore, type ToolCall } from "../../stores/chat-store.js";
import { formatDuration } from "../../lib/duration.js";
import { getTouchedFile } from "./touched-file.js";
import { ToolSafetyIndicator } from "./safety-indicator.js";
import type { ApprovalHandler } from "./google-read-approval.js";
import type { ChatSlots } from "./chat-slots.js";

// Sessions that predate backend stamping (old servers, cleared stores) scope
// to the shipped default backend.
const DEFAULT_BACKEND_ID = "claude";

/** Backend owning the session in view, scoping renderer resolution. */
function useBackendId(): string {
  return useChatStore(
    (s) => (s.activeSessionId ? s.backendIds[s.activeSessionId] : undefined) ?? DEFAULT_BACKEND_ID,
  );
}

/** The collapsed summary row. Under a coarse pointer a safety mark reaches
 * 8px past its paint (#5243), so a row carrying one keeps 8px clear of the
 * answer text above and below it. */
const SUMMARY_ROW =
  "flex min-w-0 items-center any-pointer-coarse:has-[[data-safety-indicator]]:py-[8px]";

export function ToolCallTimelineView({
  toolCalls,
  onApproval,
  live = false,
  turnId,
  slots,
}: {
  toolCalls: ToolCall[];
  onApproval: ApprovalHandler;
  /** Parent message still streaming — keep the timeline open while work runs. */
  live?: boolean;
  turnId?: string;
  slots: ChatSlots;
}) {
  const root = useBrainUiRoot();
  // Collapse the whole run to a summary row once the turn is over. History
  // messages mount collapsed; a live timeline collapses when streaming ends.
  const [collapsed, setCollapsed] = useState(!live);
  const backendId = useBackendId();
  const prevLive = useRef(live);
  useEffect(() => {
    if (prevLive.current && !live) setCollapsed(true);
    prevLive.current = live;
  }, [live]);

  // A restored card the host closed (#1072) stays open too: it is read-only,
  // and says why, so it must not fold into the summary row.
  const hasPending = toolCalls.some(
    (t) => t.policyChange || awaitsDecision(t) || (t.restored && t.readOnly),
  );
  const effectiveCollapsed = collapsed && !hasPending && !live;
  const rendererRev = slots.useEnsureRenderers(root.renderers, toolCalls, !effectiveCollapsed);

  if (toolCalls.length === 0) return null;

  if (effectiveCollapsed) {
    return (
      <div className={SUMMARY_ROW}>
        <TimelineSummaryRow
          toolCalls={toolCalls}
          backendId={backendId}
          rendererRev={rendererRev}
          onExpand={() => setCollapsed(false)}
          onPreload={slots.preloadToolCallEntry}
        />
        <ToolSafetyIndicator turnId={turnId} toolCalls={toolCalls} />
      </div>
    );
  }

  const { ToolCallEntry } = slots;
  return (
    <div>
      {!live && !hasPending && (
        <TextButton
          tone="meta"
          label="Hide steps"
          glyph={<ChevronDown />}
          onClick={() => setCollapsed(true)}
          style={{ marginBottom: 4 }}
        />
      )}
      <div className="relative ml-1 border-l-2 border-border/40 pl-4 space-y-1.5">
        {toolCalls.map((tool, index) => (
          <ToolCallEntry
            key={
              toolCalls.findIndex((t) => t.id === tool.id) === index
                ? `id:${tool.id}`
                : `repeat:${index}:${tool.id}`
            }
            toolCall={tool}
            backendId={backendId}
            onApproval={onApproval}
            turnId={turnId}
            slots={slots}
            rendererRev={rendererRev}
          />
        ))}
      </div>
    </div>
  );
}

/** Flat message slots keep a card mounted when recovered text splits its run. */
export const ToolCallTimelineCellView = memo(function ToolCallTimelineCellView({
  toolCalls,
  toolIndex,
  onApproval,
  live,
  collapsed,
  onExpand,
  onCollapse,
  turnId,
  slots,
}: {
  toolCalls: ToolCall[];
  toolIndex: number;
  onApproval: ApprovalHandler;
  live: boolean;
  collapsed: boolean;
  onExpand: () => void;
  onCollapse: () => void;
  turnId?: string;
  slots: ChatSlots;
}) {
  const root = useBrainUiRoot();
  const backendId = useBackendId();
  const hasPending = toolCalls.some(
    (t) => t.policyChange || awaitsDecision(t) || (t.restored && t.readOnly),
  );
  const effectiveCollapsed = collapsed && !hasPending && !live;
  const rendererRev = slots.useEnsureRenderers(root.renderers, toolCalls, !effectiveCollapsed);
  const first = toolIndex === 0;
  const { ToolCallEntry } = slots;
  return (
    <div
      hidden={effectiveCollapsed && !first}
      style={{
        marginTop: first ? undefined : 0,
        marginBottom: toolIndex === toolCalls.length - 1 ? undefined : 0,
      }}
    >
      {first && effectiveCollapsed && (
        <div className={SUMMARY_ROW}>
          <TimelineSummaryRow
            toolCalls={toolCalls}
            backendId={backendId}
            rendererRev={rendererRev}
            onExpand={onExpand}
            onPreload={slots.preloadToolCallEntry}
          />
          <ToolSafetyIndicator turnId={turnId} toolCalls={toolCalls} />
        </div>
      )}
      {first && !effectiveCollapsed && !live && !hasPending && (
        <TextButton
          tone="meta"
          label="Hide steps"
          glyph={<ChevronDown />}
          onClick={onCollapse}
          style={{ marginBottom: 4 }}
        />
      )}
      <div
        hidden={effectiveCollapsed}
        className="relative ml-1 border-l-2 border-border/40 pl-4"
        style={{ paddingTop: first ? undefined : 6 }}
      >
        <ToolCallEntry
          toolCall={toolCalls[toolIndex]!}
          backendId={backendId}
          onApproval={onApproval}
          turnId={turnId}
          slots={slots}
          rendererRev={rendererRev}
        />
      </div>
    </div>
  );
});

const TimelineSummaryRow = memo(function TimelineSummaryRow({
  toolCalls,
  backendId,
  rendererRev,
  onExpand,
  onPreload,
}: {
  toolCalls: ToolCall[];
  backendId: string;
  rendererRev: number;
  onExpand: () => void;
  onPreload?: () => void;
}) {
  const root = useBrainUiRoot();
  const { steps, files, errors, duration } = useMemo(() => {
    void rendererRev;
    const touched = new Set<string>();
    let errs = 0;
    let started = Infinity;
    let ended = -Infinity;
    for (const t of toolCalls) {
      let file: string | null | undefined;
      try {
        file = root.renderers.resolve(t, backendId)?.touchedFile?.(t) ?? getTouchedFile(t);
      } catch {
        file = getTouchedFile(t);
      }
      if (file) touched.add(file);
      if (t.isError) errs++;
      if (t.startedAt !== undefined && t.startedAt < started) started = t.startedAt;
      if (t.endedAt !== undefined && t.endedAt > ended) ended = t.endedAt;
    }
    return {
      steps: toolCalls.length,
      files: touched.size,
      errors: errs,
      duration:
        Number.isFinite(started) && ended > started ? formatDuration(ended - started) : null,
    };
  }, [root.renderers, toolCalls, backendId, rendererRev]);

  return (
    <button
      // raw-button: row — two-tone timeline summary with failure count and duration
      style={{ "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties}
      type="button"
      onClick={onExpand}
      onPointerEnter={onPreload}
      onFocus={onPreload}
      className="bk-row flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground/70 transition-colors hover:text-foreground"
    >
      <Layers className="h-3.5 w-3.5 shrink-0" />
      <span className="font-[family-name:var(--font-mono)]">
        {steps} step{steps === 1 ? "" : "s"}
        {files > 0 && ` · ${files} file${files === 1 ? "" : "s"} touched`}
        {duration && ` · ${duration}`}
      </span>
      {errors > 0 && (
        <span className="font-[family-name:var(--font-mono)] text-destructive">
          · {errors} failed
        </span>
      )}
      <ChevronRight className="h-3 w-3 shrink-0" />
    </button>
  );
});
