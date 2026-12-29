/**
 * `session_export` and `session_export_fetch` in the transcript (#2778): the
 * file the agent had the host prepare, which the owner downloads from here,
 * and the copy an agent made for itself. Both speak in counts; a refusal says
 * by name what was and was not made, in the words the sheet uses.
 */
import { useState } from "react";
import { Button, Callout, Label } from "@schlessera/brain-ui-kit";
import {
  formatExportBytes,
  type SessionExportCopyRefusal,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  SESSION_EXPORT_CONTRACT,
  parseToolPayload,
  type SessionExportFetchPayload,
  type SessionExportPayload,
  type ToolCallView,
} from "@schlessera/brain-ui-sdk/client";
import { useBrainApi } from "../../../root-context.js";
import { clockTime } from "../../../lib/format-time.js";
import {
  describeSessionExportFailure,
  downloadSessionExport,
  sessionExportCoverageSummary,
  type SessionExportFailure,
} from "../../../lib/session-export.js";
import { SessionExportCoverageList } from "../session-export-coverage.js";
import { ClampedPre } from "../tool-views.js";

const NOTE = "text-[13px] leading-normal text-muted-foreground";

function Refused({ refusal, message }: { refusal: { code: string }; message: string }) {
  const { title } = describeSessionExportFailure({
    kind: "refused",
    refusal: refusal as SessionExportCopyRefusal,
  });
  return (
    <div data-session-export-card="refused" className="flex flex-col gap-1.5">
      <Label text="Session export · refused" />
      <span className="text-sm font-medium text-foreground">{title}</span>
      <p className={NOTE}>{message}</p>
    </div>
  );
}

type Ready = Extract<SessionExportPayload, { status: "ready" }>;

function ReadyCard({ sessionId, exportId, filename, bytes, sha256, expiresAt, coverage }: Ready) {
  const api = useBrainApi();
  const [state, setState] = useState<"idle" | "asking" | "handed">("idle");
  const [failure, setFailure] = useState<SessionExportFailure>();
  const size = formatExportBytes(bytes);
  const until = Date.parse(expiresAt);
  // As of when the card appeared; the server has the last word on the press.
  const [expired] = useState(() => Date.now() >= until);
  const words = failure ? describeSessionExportFailure(failure) : null;

  async function download() {
    setState("asking");
    setFailure(undefined);
    const refused = await downloadSessionExport(api, sessionId, exportId);
    setFailure(refused);
    setState(refused ? "idle" : "handed");
  }

  return (
    <div data-session-export-card="ready" className="flex flex-col gap-2.5">
      <Label text={`Session export · ${expired ? "expired" : "ready"}`} />
      <p className="text-sm leading-normal text-foreground">
        {`${size} · ${sessionExportCoverageSummary(coverage)} · ${expired ? "expired at" : "until"} ${clockTime(until)}`}
      </p>
      {expired ? (
        <p className={NOTE}>The file was removed. Ask for a new export to download one.</p>
      ) : (
        <Button
          label={
            state === "asking" ? "Starting…" : state === "handed" ? "Download again" : "Download"
          }
          ariaLabel={`${state === "handed" ? "Download session export again" : "Download session export"}, ${size}`}
          tone="primary"
          center
          block={false}
          style={{ minHeight: 44, alignSelf: "flex-start" }}
          ariaDisabled={state === "asking"}
          onClick={() => {
            if (state !== "asking") void download();
          }}
        />
      )}
      <p role="status" className={state === "handed" ? NOTE : "bk-sr-only"}>
        {state === "handed"
          ? "Handed to your browser. Check that it finishes saving the file."
          : ""}
      </p>
      {words ? (
        <div role="alert">
          <Callout tone="amber" variant="boxed" text={`${words.title}. ${words.text}`} />
        </div>
      ) : null}
      <SessionExportCoverageList coverage={coverage} filename={filename} sha256={sha256} />
    </div>
  );
}

/** The file itself, below its step in the answer: where an owner downloads it. */
export function SessionExportInlineCard({ tool }: { tool: ToolCallView }) {
  const payload = parseToolPayload(SESSION_EXPORT_CONTRACT, tool.output);
  if (payload?.status !== "ready") return null;
  return (
    <div className="rounded-xl border border-border bg-surface p-3.5">
      <ReadyCard {...payload} />
    </div>
  );
}

/** The step in the timeline: what the export holds, or why there is none. */
export function SessionExportCard(payload: SessionExportPayload) {
  if (payload.status === "refused") return <Refused {...payload} />;
  const { bytes, coverage, filename, sha256 } = payload;
  return (
    <div data-session-export-card="step" className="flex flex-col gap-1.5">
      <p
        className={NOTE}
      >{`${formatExportBytes(bytes)} · ${sessionExportCoverageSummary(coverage)}`}</p>
      <SessionExportCoverageList coverage={coverage} filename={filename} sha256={sha256} />
    </div>
  );
}

export function SessionExportFetchCard(payload: SessionExportFetchPayload) {
  if (payload.status === "refused")
    return (
      <>
        <Refused {...payload} />
        {payload.residual ? (
          <p className={NOTE}>
            {`A partial copy of ${formatExportBytes(payload.residual.bytes)} could not be removed. It goes with the turn's temporary files.`}
          </p>
        ) : null}
      </>
    );
  return (
    <div data-session-export-card="copied" className="flex flex-col gap-1.5">
      <Label text="Session export · copied" />
      <p className="text-sm leading-normal text-foreground">
        {`Copied to agent temp · ${formatExportBytes(payload.bytes)} · sha ${payload.sha256.slice(0, 8)}…`}
      </p>
      <p className={NOTE}>For this turn only. It is not kept in the brain.</p>
    </div>
  );
}

/** No payload: the host refused the call itself, or an older server answered. */
export function SessionExportFallback({ tool }: { tool: ToolCallView }) {
  return tool.output ? <ClampedPre text={tool.output} isError={tool.isError} /> : null;
}
