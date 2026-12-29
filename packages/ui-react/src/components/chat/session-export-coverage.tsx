import { useId, useState, type ReactNode } from "react";
import { Label, TextButton } from "@schlessera/brain-ui-kit";
import {
  sessionExportCoverageLines,
  type SessionExportCoverageFacts,
} from "../../lib/session-export.js";

/**
 * What an export left out (`−`) and what was missing from the stored records
 * (`!`), one line each: counts and sizes, never a value, a name or a path
 * from the session.
 */
export function SessionExportCoverageList({
  coverage,
  filename,
  sha256,
  open: openAtFirst = false,
  children,
}: {
  coverage: SessionExportCoverageFacts;
  filename: string;
  sha256: string;
  open?: boolean;
  /** An action on the file these details describe. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(openAtFirst);
  const id = useId();
  const lines = sessionExportCoverageLines(coverage);
  return (
    <>
      <TextButton
        label="Coverage details"
        tone="meta"
        iconEnd={open ? "expand" : "collapse"}
        expanded={open}
        controls={id}
        onClick={() => setOpen(!open)}
        style={{ minHeight: 44, alignSelf: "flex-start" }}
      />
      <div id={id} hidden={!open} className="min-w-0">
        <div className="flex flex-col gap-2.5">
          {lines.length ? (
            <ul className="flex flex-col gap-1.5" data-export-coverage="">
              {lines.map(({ mark, kind, text }) => (
                <li key={text} className="flex gap-2 text-[13px] leading-normal text-foreground">
                  <span aria-hidden="true" className="w-3 flex-none text-center font-mono">
                    {mark}
                  </span>
                  <span className="min-w-0">
                    <span className="bk-sr-only">
                      {kind === "missing" ? "Missing: " : "Left out: "}
                    </span>
                    {text}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] leading-normal text-foreground">
              Nothing was left out, and nothing stored was missing.
            </p>
          )}
          <Label text="File" />
          <p className="break-all font-mono text-[11px] leading-normal text-muted-foreground">
            {filename}
            <br />
            sha256 {sha256}
          </p>
          {children}
        </div>
      </div>
    </>
  );
}
