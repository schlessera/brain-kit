import { Button, InlineToast, Overlay } from "@schlessera/brain-ui-kit";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ConnectionReport } from "../../lib/connection-report.js";
import { triggerDownload } from "../../lib/share.js";

type Outcome = "copied" | "saved" | "copy-failed" | "save-failed";

/**
 * The last look at a connection report before it leaves (#1720). The text is
 * the one built when the sheet opened, and Copy and Download export that
 * string and no other.
 */
export function ConnectionReportReview({
  report,
  onClose,
}: {
  report: ConnectionReport;
  onClose: () => void;
}) {
  const [{ text, filename }] = useState(report);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  async function copy() {
    setOutcome(null);
    try {
      await navigator.clipboard.writeText(text);
      setOutcome("copied");
    } catch {
      field.current?.focus();
      field.current?.select();
      setOutcome("copy-failed");
    }
  }
  function download() {
    setOutcome(null);
    try {
      triggerDownload(new File([text], filename, { type: "text/plain;charset=utf-8" }));
      setOutcome("saved");
    } catch {
      setOutcome("save-failed");
    }
  }

  return createPortal(
    <Overlay
      open
      variant="dialog"
      size="lg"
      title="What will be shared"
      subtitle="Nothing leaves until you choose."
      data-connection-report=""
      initialFocus={heading}
      onClose={onClose}
      returnFocus={() => (opener?.isConnected ? opener : null)}
    >
      <h2 ref={heading} tabIndex={-1} className="bk-sr-only">
        What will be shared
      </h2>
      <textarea
        ref={field}
        readOnly
        value={text}
        aria-label="Exact report text"
        spellCheck={false}
        className="min-h-48 w-full tablet:min-h-72 rounded-lg border border-border bg-surface-raised p-3 font-mono text-xs leading-5 text-foreground"
      />
      <p className="my-3 text-xs text-muted-foreground">
        never: messages · audio · keys · addresses · file paths
      </p>
      <div className="flex flex-col gap-y-4">
        <Button label="Copy" onClick={() => void copy()} reach />
        <Button label="Download .txt" tone="ghost" onClick={download} reach />
      </div>
      <div role="status" className="mt-3 text-xs text-foreground">
        {outcome === "copied" || outcome === "saved" ? (
          <InlineToast
            text={outcome === "copied" ? "Report copied" : `Report saved as ${filename}`}
            target=""
            effect=""
            undoLabel=""
            announce={false}
          />
        ) : outcome === "copy-failed" ? (
          "Couldn't copy · select the text above and copy it"
        ) : outcome === "save-failed" ? (
          "Couldn't save the file · use Copy instead"
        ) : null}
      </div>
    </Overlay>,
    document.body,
  );
}
