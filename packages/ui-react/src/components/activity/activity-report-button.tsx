import { Flag } from "../icons.js";
import { cn } from "../../lib/utils.js";

/** The accessible name, the same at every width. */
export function reportButtonName(title: string, outcome: string, when: string): string {
  return `Send bug report: ${title}, ${outcome}, ${when}`;
}

/**
 * The control itself. On a row it is a 44px sibling of the row (never inside
 * it) whose visible text is `Report` below `tablet:`; in detail it always
 * reads `Send bug report`. A native button so its accessible name can carry
 * the run it reports.
 */
export function ReportButton({
  runId,
  name,
  placement,
  onClick,
}: {
  runId: string;
  name: string;
  placement: "row" | "detail";
  onClick: () => void;
}) {
  return (
    <button
      // raw-button: api — responsive Report / Send bug report label cannot fit Button
      type="button"
      aria-label={name}
      data-report-run={runId}
      onClick={onClick}
      className={cn(
        "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-transparent px-2 text-xs text-foreground transition-colors hover:bg-surface-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bk-focus-ring)]",
        placement === "detail" && "w-full px-3 tablet:w-auto",
      )}
    >
      <Flag aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-destructive" />
      {placement === "row" ? (
        <>
          <span className="tablet:hidden">Report</span>
          <span className="hidden tablet:inline">Send bug report</span>
        </>
      ) : (
        <span>Send bug report</span>
      )}
    </button>
  );
}
