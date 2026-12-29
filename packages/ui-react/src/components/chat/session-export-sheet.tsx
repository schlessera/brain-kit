import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Button, Label, Meter, Overlay } from "@schlessera/brain-ui-kit";
import {
  formatExportBytes,
  type SessionExportLimits,
  type SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { useSessionExport } from "../../hooks/use-session-export.js";
import { clockTime } from "../../lib/format-time.js";
import {
  coverageFacts,
  describeSessionExportFailure,
  sessionExportCoverageSummary,
} from "../../lib/session-export.js";
import type { SessionExportTarget } from "../../stores/session-export-state.js";
import { SessionExportCoverageList } from "./session-export-coverage.js";

const TITLE = "Export session evidence";
const TARGET = { minHeight: 44 };
const ROW = { ...TARGET, flex: "1 1 0", width: "auto" };
const NOTE = "text-[13px] leading-normal text-muted-foreground";

const at = (iso: string) => clockTime(Date.parse(iso));
const duration = (seconds: number) =>
  seconds % 3600 === 0 ? `${seconds / 3600} h` : `${Math.round(seconds / 60)} min`;

/** What the last fetch of a ready file came to. `sent` is the server's side only. */
function transferLine(status: SessionExportStatus): string | null {
  const { transfer, artifact } = status;
  if (!transfer || !artifact) return null;
  const size = formatExportBytes(artifact.bytes);
  const part = `${formatExportBytes(transfer.bytesSent)} of ${size}`;
  const agent = transfer.surface === "bridge";
  if (transfer.state === "active")
    return agent ? `The agent is copying it (${part}).` : `Sending (${part}).`;
  if (transfer.state === "incomplete")
    return agent
      ? `The agent's last copy is incomplete (${part}).`
      : `Last download incomplete (${part}).`;
  const when = at(transfer.endedAt ?? transfer.startedAt);
  return agent
    ? `The agent copied it to its temporary files at ${when}.`
    : `Sent by the server at ${when} (${size}). Check that your browser finished saving it.`;
}

function limitsLine({ sourceBytes, outputBytes, ttlSeconds }: SessionExportLimits): string {
  return `Limits: ${formatExportBytes(sourceBytes)} read · ${formatExportBytes(outputBytes)} file · ready for ${duration(ttlSeconds)}`;
}

/**
 * Export session evidence (#2778): one sheet, bound to the session it was
 * opened on. The server prepares the file whether or not the sheet stays
 * open, so closing it cancels nothing. What a file holds is told by counts;
 * none of its content is shown here.
 */
export function SessionExportSheet({
  target,
  onClose,
}: {
  target: SessionExportTarget;
  onClose: () => void;
}) {
  const wide = useMediaQuery("(min-width: 768px)");
  const { view, load, prepare, cancel, discard, download } = useSessionExport(target.sessionId);
  const { phase, status, limits, failure, busy } = view;
  const artifact = phase === "ready" ? status?.artifact : undefined;

  const heading = useRef<HTMLElement | null>(null);
  const surface = useRef<HTMLElement | null>(null);
  const primary = useRef<HTMLDivElement>(null);
  const lead = useRef<HTMLDivElement>(null);

  // Focus follows a change only where the reader still is. A control that
  // went away took its focus along; a file that became ready calls for it.
  const shown = useRef(phase);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = phase;
    const active = document.activeElement;
    const inside = !!active && !!surface.current?.contains(active);
    if (before === phase ? inside : inside && !(before === "preparing" && phase === "ready"))
      return;
    if (
      !surface.current ||
      (active && !inside && active !== document.body && !active.matches("dialog"))
    )
      return;
    // Not the cancel button: a second Enter on Prepare must not undo it.
    (phase === "preparing" || !primary.current ? lead.current : primary.current)?.focus();
  });

  const words = failure
    ? describeSessionExportFailure(failure, limits?.effectiveMaxSizeAllowances)
    : null;
  const again =
    failure?.kind === "unreachable" && !limits
      ? { label: "Try again", run: () => void load() }
      : failure?.kind === "refused" &&
          (failure.refusal.retry ||
            ["expired", "artifact-lost", "unknown-export", "cancelled"].includes(
              failure.refusal.code,
            ))
        ? {
            label:
              failure.refusal.retry && failure.refusal.code !== "cancelled"
                ? "Try again"
                : "Prepare again",
            run: () => void prepare(),
          }
        : null;
  const refused = words ? (
    <div role="alert" className="flex flex-col gap-1.5" data-export-refusal="">
      <span className="text-sm font-medium text-foreground">{words.title}</span>
      <p className={NOTE}>{words.text}</p>
    </div>
  ) : null;

  let main: ReactNode;
  let actions: ReactNode;
  if (phase === "loading") {
    main = <p className={NOTE}>Asking the server…</p>;
    actions = <Button label="Close" tone="ghost" center style={TARGET} onClick={onClose} />;
  } else if (phase === "preparing" && status) {
    main = (
      <>
        <p className={NOTE}>
          Reading this session's retained records. You can close this sheet; preparation keeps
          going.
        </p>
        {status.progress ? <SourceGauge {...status.progress} /> : null}
        {refused}
      </>
    );
    actions = (
      <Button
        label={busy === "cancel" ? "Cancelling…" : "Cancel preparation"}
        tone="danger"
        center
        style={TARGET}
        disabled={busy === "cancel"}
        onClick={cancel}
      />
    );
  } else if (phase === "ready" && artifact) {
    const size = formatExportBytes(artifact.bytes);
    const line =
      transferLine(status!) ??
      (view.handed ? "Handed to your browser. Check that it finishes saving the file." : null);
    main = (
      <>
        <span className="text-base text-foreground">{`Ready · ${size}`}</span>
        <p className={NOTE}>
          {`Available to download until ${at(artifact.expiresAt)}. Downloading doesn't extend that.`}
        </p>
        <p className="font-mono text-[11px] leading-normal text-muted-foreground">
          {sessionExportCoverageSummary(coverageFacts(artifact.coverage))}
        </p>
        {line ? (
          <p className={NOTE} data-export-transfer="">
            {line}
          </p>
        ) : null}
        {refused}
      </>
    );
    const verb = status!.transfer?.surface === "api" || view.handed ? "Download again" : "Download";
    actions = (
      <>
        <Button
          label={busy === "download" ? "Starting…" : verb}
          ariaLabel={`${verb === "Download" ? "Download session export" : "Download session export again"}, ${size}`}
          tone="primary"
          center
          style={ROW}
          ariaDisabled={!!busy}
          buttonRef={primary}
          onClick={() => {
            if (!busy) download();
          }}
        />
      </>
    );
  } else if (phase === "ended") {
    main = refused;
    actions = (
      <>
        {again ? (
          <Button
            label={busy === "prepare" ? "Starting…" : again.label}
            tone="primary"
            center
            style={ROW}
            ariaDisabled={!!busy}
            buttonRef={primary}
            onClick={() => {
              if (!busy) again.run();
            }}
          />
        ) : null}
        <Button
          label="Close"
          tone="ghost"
          center
          style={ROW}
          {...(again ? {} : { buttonRef: primary })}
          onClick={onClose}
        />
      </>
    );
  } else {
    main = (
      <>
        <p className={NOTE}>
          Private to you: prepared on this server, saved by your browser. Tool results may contain
          anything a tool read.
        </p>
        <p className={NOTE}>
          Left out: recorded thinking, images, credential values, and what was read from credential
          and settings files. The file says how much.
        </p>
        {limits ? (
          <p className="font-mono text-[11px] leading-normal text-muted-foreground">
            {limitsLine(limits)}
          </p>
        ) : null}
        {refused}
      </>
    );
    actions = (
      <>
        <Button
          label={busy === "prepare" ? "Starting…" : failure ? "Try again" : "Prepare export"}
          tone="primary"
          center
          style={ROW}
          ariaDisabled={!!busy}
          buttonRef={primary}
          onClick={() => {
            if (!busy) void prepare();
          }}
        />
        <Button label="Cancel" tone="ghost" center style={ROW} onClick={onClose} />
      </>
    );
  }

  const details = artifact ? (
    <section
      aria-label="Coverage"
      className="flex min-w-0 flex-col gap-2 md:border-l md:border-border md:pl-5"
    >
      <SessionExportCoverageList
        coverage={coverageFacts(artifact.coverage)}
        filename={artifact.filename}
        sha256={artifact.sha256}
        open={wide}
      >
        <Button
          label={busy === "discard" ? "Discarding…" : "Discard export"}
          tone="ghost"
          center
          block={false}
          style={{ ...TARGET, alignSelf: "flex-start" }}
          ariaDisabled={!!busy}
          onClick={() => {
            if (!busy) discard();
          }}
        />
      </SessionExportCoverageList>
    </section>
  ) : null;

  return (
    <Overlay
      open
      variant={wide ? "dialog" : "sheet"}
      size={wide ? "xl" : "lg"}
      title={TITLE}
      subtitle={target.title}
      onClose={onClose}
      surfaceRef={(node) => {
        surface.current = node;
        const title = node?.querySelector<HTMLElement>("[data-bk-bottom-sheet] span[id]") ?? null;
        if (title) title.tabIndex = -1;
        heading.current = title;
      }}
      initialFocus={heading}
      data-session-export={phase}
    >
      <Announcer status={status} phase={phase} />
      <div className={details && wide ? "grid grid-cols-2 gap-5" : "flex flex-col gap-4"}>
        <div className="flex min-w-0 flex-col gap-4">
          <div ref={lead} tabIndex={-1} className="flex flex-col gap-3 outline-none">
            {main}
            {view.stale ? (
              <p className={NOTE}>
                {view.stale.kind === "refused"
                  ? describeSessionExportFailure(view.stale).text
                  : "The server isn't answering."}{" "}
                This is what it last said.
              </p>
            ) : null}
          </div>
          {/* Each state has its own buttons: a second Enter on Prepare must not reach Cancel. */}
          <div key={phase} className="flex flex-wrap gap-2.5">
            {actions}
          </div>
        </div>
        {details}
      </div>
    </Overlay>
  );
}

/** How much of the source limit was read: never how much of the work is done. */
function SourceGauge({
  inspectedBytes,
  limitBytes,
}: {
  inspectedBytes: number;
  limitBytes: number;
}) {
  const text = `${formatExportBytes(inspectedBytes)} of ${formatExportBytes(limitBytes)} source limit read`;
  return (
    <div
      role="meter"
      aria-label="Source limit read"
      aria-valuemin={0}
      aria-valuemax={limitBytes}
      aria-valuenow={Math.min(inspectedBytes, limitBytes)}
      aria-valuetext={text}
      className="flex flex-col gap-2"
    >
      <Label text={text} caps={false} size={11} />
      <Meter value={(inspectedBytes / limitBytes) * 100} tone="amber" />
    </div>
  );
}

/** The one polite live region: a change of state, and the gauge in quarters. */
function Announcer({ phase, status }: { phase: string; status: SessionExportStatus | undefined }) {
  const { progress, artifact } = status ?? {};
  const quarter = progress
    ? Math.floor((progress.inspectedBytes / progress.limitBytes) * 4) * 25
    : 0;
  const text =
    phase === "preparing"
      ? quarter
        ? `Preparing. ${quarter} percent of the source limit read.`
        : "Preparing the export."
      : phase === "ready" && artifact
        ? [`Ready, ${formatExportBytes(artifact.bytes)}.`, settledTransfer(status!)]
            .filter(Boolean)
            .join(" ")
        : "";
  return (
    <p role="status" className="bk-sr-only">
      {text}
    </p>
  );
}

/** Not the running count of a download, which would be read out every second. */
const settledTransfer = (status: SessionExportStatus) =>
  status.transfer?.state === "active" ? "" : transferLine(status);
