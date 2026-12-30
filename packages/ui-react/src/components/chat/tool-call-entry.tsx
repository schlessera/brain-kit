import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { Button, ToolResultCut } from "@schlessera/brain-ui-kit";
import { GITHUB_TOOL_NAMES, GMAIL_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ToolRenderer, ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronRight, FileText, X } from "../icons.js";
import { useBrainUiRoot } from "../../root-context.js";
import { awaitsDecision, type ToolCall } from "../../stores/chat-store.js";
import { restoredApprovalWord } from "../../lib/restored-approvals.js";
import { cn } from "../../lib/utils.js";
import { ClampedPre, formatTokenCount, getToolLabel, PlainInputView } from "./tool-views.js";
import { formatDuration } from "../../lib/duration.js";
import { fallbackRenderer, GENERIC_RENDERER, registerCoreRenderers } from "./renderers/core.js";
import { needsHeavyRenderer } from "./renderers/heavy-names.js";
import {
  getHeavyRenderersSnapshot,
  loadHeavyRenderers,
  subscribeHeavyRenderers,
} from "./renderers/heavy-loader.js";
import { linkToolView } from "./renderers/payload-cache.js";
import { ToolRendererBoundary } from "./tool-renderer-boundary.js";
import { RefusedPressFocus } from "../../lib/refused-press-focus.js";
import { childSpans, spanForTool, useActivityStore } from "../../stores/activity-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useNow } from "../../hooks/use-now.js";
import { SpanStatusDot } from "../activity/span-bits.js";
import { CopyButton, EnclosingCopyControl } from "./copy-button.js";
import { clockTime } from "../../lib/format-time.js";
import { apifyToolName, googleSendRefusal, isGoogleReadRequest } from "./tool-predicates.js";
import { bridgeToolOf } from "../../lib/tool-names.js";
import { ToolSafetyIndicator } from "./safety-indicator.js";
import type { ApprovalHandler } from "./google-read-approval.js";
import type { ChatSlots } from "./chat-slots.js";

const EXPANDED_DETAIL_STYLE: CSSProperties = { height: "auto" };

export interface ToolCallEntryProps {
  toolCall: ToolCall;
  backendId: string;
  onApproval: ApprovalHandler;
  turnId?: string;
  slots: ChatSlots;
  rendererRev: number;
}

/**
 * Memoized (#4748): the store keeps a tool call's object identity until that
 * call changes, and the other props are stable, so a frame that only grows
 * the answer's text re-renders no completed row.
 */
export const ToolCallEntry = memo(function ToolCallEntry(props: ToolCallEntryProps) {
  const { toolCall } = props;
  // Above the boundary: a caught throw remounts the row, and the row a user
  // just opened should stay open in its generic view.
  const [expanded, setExpanded] = useState(toolCall.status === "pending_approval");
  const prevStatus = useRef(toolCall.status);

  useEffect(() => {
    if (toolCall.status === "pending_approval" && prevStatus.current !== "pending_approval") {
      setExpanded(true);
    } else if (
      prevStatus.current === "pending_approval" &&
      toolCall.status !== "pending_approval"
    ) {
      setExpanded(false);
    }
    prevStatus.current = toolCall.status;
  }, [toolCall.status]);

  // The row owns focus recovery for its approval card (#5579): when the host makes a read card a
  // mail card or the reverse, the row draws another component, and only the row outlives the swap.
  return (
    <RefusedPressFocus>
      <ToolRendererBoundary toolCall={toolCall}>
        {(failed) => (
          <ToolCallEntryView
            {...props}
            fallback={failed}
            expanded={expanded}
            setExpanded={setExpanded}
          />
        )}
      </ToolRendererBoundary>
    </RefusedPressFocus>
  );
});

/**
 * A call of a Google tool (#5560): raised for a Google approval, or named as
 * one, which is how a row restored from history still says so. Its input can
 * carry words taken from mail, and this app may not read its shape at all, so
 * it is drawn as plain text (`PlainInputView`), never read for file paths.
 */
function googleRow(toolCall: ToolCall): boolean {
  // Any spelling, known to this app or not: the plain text view is the safe one.
  const named = toolCall.bridgeTool ?? toolCall.name;
  return toolCall.approvalKind === "google" || /(^|__)brain_google_/.test(named);
}

const GITHUB_TOOLS = new Set<string>(Object.values(GITHUB_TOOL_NAMES));
const GMAIL_TOOLS = new Set<string>(Object.values(GMAIL_TOOL_NAMES));

/**
 * Where a cut result came from, as the reader knows it (#4652), for the row's
 * `ToolResultCut`: the service a tool pack draws, read from the bridge tool
 * the call is. Any other tool's note says "This result".
 */
function cutSource(tool: ToolCall): string | undefined {
  const name = bridgeToolOf(tool);
  if (name === null) return undefined;
  if (GITHUB_TOOLS.has(name)) return "GitHub";
  if (GMAIL_TOOLS.has(name)) return "Gmail";
  return apifyToolName(tool) ? "Apify" : undefined;
}

function resolveQuietly(
  renderers: ToolRendererRegistry,
  toolCall: ToolCall,
  backendId: string,
): ToolRenderer | null {
  try {
    return renderers.resolve(toolCall, backendId);
  } catch {
    return null;
  }
}

function ToolCallEntryView({
  toolCall,
  backendId,
  onApproval,
  fallback,
  expanded,
  setExpanded,
  turnId,
  slots,
  rendererRev,
}: ToolCallEntryProps & {
  fallback: boolean;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
}) {
  void rendererRev;
  const root = useBrainUiRoot();
  registerCoreRenderers(root.renderers);
  const { PolicyChangeCard, GoogleReadApproval, ToolPermissionCard } = slots;
  // One clock for live and reloaded views: when the activity stream carries
  // this call's span, its server-stamped timing wins over the client stamps
  // (which don't exist at all for history-loaded messages). Selecting the
  // span itself (a stable reference) rather than a derived timing object
  // keeps every other entry from re-rendering on every activity delta.
  const span = useActivityStore((s) => spanForTool(s, toolCall.id));
  // Memoized with its source, so a re-render that changed nothing hands the
  // renderer the same object; linked, so a payload parsed for the header is
  // the one the expanded output reads from the store object.
  const timed: ToolCall = useMemo(
    () =>
      span
        ? linkToolView(
            {
              ...toolCall,
              startedAt: span.waitUntil ?? span.startedAt,
              ...(span.endedAt !== undefined ? { endedAt: span.endedAt } : {}),
            },
            toolCall,
          )
        : toolCall,
    [toolCall, span],
  );
  const ownCall = useMemo(() => [toolCall], [toolCall]);
  const heavySnap = useSyncExternalStore(
    subscribeHeavyRenderers,
    getHeavyRenderersSnapshot,
    getHeavyRenderersSnapshot,
  );
  // Resolve the renderer for this tool (backend-scoped exact -> global exact ->
  // shape-sniffing predicate). Falls back to the generic renderer. After a
  // renderer failed, a renderer with `copyText` keeps its shown text instead.
  // While a heavy pack (e.g. Gmail/Calendar untrusted-output renderers) is
  // still loading or failed to load, fail closed instead of exposing raw
  // output/copy through GENERIC_RENDERER.
  const resolved = fallback ? null : root.renderers.resolve(toolCall, backendId);
  const pendingHeavy =
    !fallback &&
    needsHeavyRenderer(toolCall) &&
    (resolved === null || resolved === GENERIC_RENDERER);
  useEffect(() => {
    if (!pendingHeavy) return;
    if (heavySnap.status === "loaded") {
      void loadHeavyRenderers(root.renderers);
      return;
    }
    if (heavySnap.status !== "error" || typeof window === "undefined") return;
    const retry = () => {
      void loadHeavyRenderers(root.renderers);
    };
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("online", retry);
    };
  }, [pendingHeavy, heavySnap.status, root.renderers]);
  const renderer: ToolRenderer = fallback
    ? fallbackRenderer(resolveQuietly(root.renderers, toolCall, backendId))
    : (resolved ?? GENERIC_RENDERER);
  const Icon = renderer.icon ?? FileText;
  const label =
    typeof renderer.label === "function"
      ? renderer.label(toolCall)
      : (renderer.label ?? getToolLabel(toolCall));
  const isPending = awaitsDecision(toolCall);
  // A visible permission control must stay put during a native touch (#1217).
  // Entrance animation only runs on non-pending details and uses opacity only so targets stay put.
  const animateDetails = !isPending;
  // A restored card the host no longer lists as pending (#1072, D52 §4 R3):
  // read-only, with the host fact that closed it. Nothing on it can reply.
  const closed = toolCall.restored ? toolCall.readOnly : undefined;
  const closedWord = restoredApprovalWord(closed);
  const summary = renderer.summary?.(timed) ?? null;
  const meta = renderer.meta?.(timed) ?? null;
  const Input = renderer.Input;
  const Output = renderer.Output;
  const googleRefusal = googleSendRefusal(toolCall);

  // A coarse pointer's 8px mark reach (#5243) needs 8px clear of the card
  // below and the step above; nothing is added when there is no mark.
  if (toolCall.policyChange)
    return (
      <div data-tool-call={toolCall.id}>
        <div className="any-pointer-coarse:has-[[data-safety-indicator]]:py-[8px]">
          <ToolSafetyIndicator turnId={turnId} toolCalls={ownCall} />
        </div>
        <PolicyChangeCard toolCall={toolCall} onApproval={onApproval} />
      </div>
    );
  // Google's approval of a read is its own row (#5208): no tool ran under this id, and no result follows.
  if (toolCall.approvalKind === "google" && isGoogleReadRequest(toolCall))
    return (
      <div data-tool-call={toolCall.id}>
        <GoogleReadApproval toolCall={toolCall} onApproval={onApproval} />
      </div>
    );
  return (
    <div className="relative" data-tool-call={toolCall.id}>
      <div className="flex min-w-0 items-center any-pointer-coarse:has-[[data-safety-indicator]]:pt-[max(2px,calc(8px_-_0.375rem))] any-pointer-coarse:has-[[data-safety-indicator]]:pb-[8px]">
        <div className="relative w-full">
          <span
            aria-hidden="true"
            data-timeline-dot=""
            className={cn(
              "absolute -left-[21px] text-xs top-[calc(0.375rem_+_0.5lh_-_0.3125rem)] h-2.5 w-2.5 rounded-full border-2 border-background",
              toolCall.status === "streaming" && "bg-primary-mark animate-pulse",
              isPending && "bg-primary-mark",
              toolCall.status === "approved" && "bg-accent-mark",
              toolCall.status === "denied" && "bg-destructive-mark",
              toolCall.status === "complete" &&
                (toolCall.isError ? "bg-destructive-mark" : "bg-accent-mark"),
              (!["streaming", "pending_approval", "approved", "denied", "complete"].includes(
                toolCall.status,
              ) ||
                (toolCall.status === "pending_approval" && !isPending)) &&
                "bg-muted-foreground",
            )}
            style={isPending ? { animation: "breathe 2s ease-in-out infinite" } : undefined}
          />
          <button
            // raw-button: row — tool header with icon, mono label and summary
            style={{ "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties}
            onClick={() => setExpanded(!expanded)}
            className={cn(
              "bk-row flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-xs transition-colors",
              toolCall.isError
                ? "text-destructive/80 hover:text-destructive"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon className="mt-[calc((1lh_-_0.875rem)_/_2)] h-3.5 w-3.5 shrink-0" />
            <span
              className={cn(
                "font-[family-name:var(--font-mono)] font-medium",
                toolCall.approvalKind === "google" && "min-w-0 break-all",
              )}
            >
              {label}
            </span>
            {summary && (
              <span
                className={cn(
                  "truncate",
                  toolCall.isError ? "text-destructive/60" : "text-muted-foreground/70",
                )}
              >
                {summary}
              </span>
            )}
            <span className="ml-auto flex min-h-[1lh] shrink-0 items-center gap-2">
              {(isPending || closed) && toolCall.restored && (
                <span
                  data-restored-approval=""
                  className="rounded-full border border-border-subtle px-1.5 py-px font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground"
                >
                  restored
                </span>
              )}
              {meta && (
                <span className="font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/50">
                  {meta}
                </span>
              )}
              {!(closed && toolCall.status === "pending_approval") &&
                !toolCall.voicePermission?.word && (
                  <StatusIndicator status={toolCall.status} isError={toolCall.isError} />
                )}
            </span>
          </button>
        </div>
        <ToolSafetyIndicator turnId={turnId} toolCalls={ownCall} />
      </div>

      {closedWord && (
        <p
          data-restored-closure={closed}
          className="pb-1 pl-[30px] pr-2 font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground"
        >
          {closedWord}
        </p>
      )}

      {toolCall.voicePermission?.word && (
        <p data-voice-permission-receipt="" className="px-2 text-xs text-foreground">
          {toolCall.voicePermission.word}
          {toolCall.voicePermission.heardAt && (
            <span> · heard “brain, stop” · {clockTime(toolCall.voicePermission.heardAt)}</span>
          )}
        </p>
      )}

      {/* Live subagent state for tool fan-outs, fed by the activity stream. */}
      {renderer.subagentRows && <SubagentEntryRows agentToolUseId={toolCall.id} />}

      {/* Expandable detail */}
      {expanded && (
        <div
          className={cn("overflow-hidden", animateDetails && "bk-enter-detail")}
          style={EXPANDED_DETAIL_STYLE}
        >
          <div
            className={cn(
              "mt-1 space-y-2",
              !isPending && "rounded-lg p-3 border border-border-subtle bg-surface",
            )}
          >
            {isPending && (
              <ToolPermissionCard
                toolCall={toolCall}
                backendId={backendId}
                onApproval={onApproval}
                renderer={fallback ? GENERIC_RENDERER : undefined}
              />
            )}

            {!isPending && pendingHeavy ? (
              heavySnap.status === "error" ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center gap-2 text-xs text-destructive"
                >
                  <span>Couldn’t load this tool view.</span>
                  <Button
                    label="Retry"
                    tone="ghost"
                    size="sm"
                    block={false}
                    onClick={() => void loadHeavyRenderers(root.renderers)}
                  />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground" role="status">
                  Loading tool view…
                </p>
              )
            ) : (
              <>
                {!isPending &&
                  Input &&
                  (googleRow(toolCall) ? (
                    <PlainInputView input={toolCall.input} />
                  ) : (
                    <Input tool={toolCall} />
                  ))}

                {toolCall.output && Output && (
                  <div className="relative">
                    <span className="absolute right-1 top-1 z-10 flex">
                      <CopyButton
                        label="Copy output"
                        getText={() =>
                          googleRefusal ?? renderer.copyText?.(toolCall) ?? toolCall.output!
                        }
                        size="sm"
                        tone="overlay"
                      />
                    </span>
                    <EnclosingCopyControl>
                      {googleRefusal ? (
                        <ClampedPre text={googleRefusal} isError />
                      ) : (
                        <Output tool={toolCall} />
                      )}
                    </EnclosingCopyControl>
                  </div>
                )}
              </>
            )}

            {toolCall.outputCut && (
              <ToolResultCut
                source={cutSource(toolCall)}
                kept={toolCall.output && Output ? "start" : "none"}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Compact live status of one Agent fan-out: what the subagent is, its state,
 * elapsed time and step count — with a tap opening the drill-in view. Data
 * comes from the activity stream (session subscription); on a host without
 * activity recording this renders nothing and the entry stays as before.
 */
function SubagentEntryRows({ agentToolUseId }: { agentToolUseId: string }) {
  const span = useActivityStore((s) => spanForTool(s, agentToolUseId));
  const stepCount = useActivityStore(useShallow((s) => childSpans(s, agentToolUseId).length));
  const pushSubagentView = useUIStore((s) => s.pushSubagentView);
  const now = useNow();
  if (!span || span.kind !== "subagent") return null;

  const description = span.subagent?.description ?? "subagent";
  const tokens = span.subagent?.totalTokens ?? null;
  const elapsed = formatDuration((span.endedAt ?? now) - span.startedAt);

  return (
    <button
      // raw-button: row — subagent entry with status dot, description and mono metadata
      style={{ "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties}
      type="button"
      onClick={() => pushSubagentView(agentToolUseId)}
      className="bk-row ml-6 flex w-[calc(100%-1.5rem)] items-center gap-2 rounded-md px-2 py-1 text-[11px] text-muted-foreground/80 transition-colors hover:text-foreground"
    >
      <SpanStatusDot span={span} />
      <span className="truncate">{description}</span>
      <span className="ml-auto shrink-0 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/50">
        {stepCount > 0 && `${stepCount} step${stepCount === 1 ? "" : "s"} · `}
        {tokens !== null && `${formatTokenCount(tokens)} tok · `}
        {elapsed}
      </span>
      <ChevronRight className="h-3 w-3 shrink-0" />
    </button>
  );
}

function StatusIndicator({ status, isError }: { status: ToolCall["status"]; isError?: boolean }) {
  switch (status) {
    case "streaming":
      return (
        <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary-mark" />
      );
    case "pending_approval":
      return (
        <span className="rounded bg-primary-fill/20 px-1.5 py-0.5 text-[10px] font-medium text-primary">
          Approval needed
        </span>
      );
    case "approved":
      return <Check className="h-3 w-3 text-accent" />;
    case "denied":
      return <X className="h-3 w-3 text-destructive" />;
    case "complete":
      return isError ? (
        <X className="h-3 w-3 text-destructive" />
      ) : (
        <Check className="h-3 w-3 text-muted-foreground/50" />
      );
  }
}
