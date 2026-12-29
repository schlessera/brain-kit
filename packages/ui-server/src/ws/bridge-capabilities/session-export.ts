import {
  describeSessionExportRefusal,
  type SessionExportCopyRefusal,
  type SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import type { SessionExportPayload } from "@schlessera/brain-ui-sdk/tool-contracts";
import { waitWhile } from "../../brain/authority-hold.js";
import { STORAGE_SETTLEMENT_MS } from "../../db/settlement.js";
import type { ExportRequester } from "../../session-evidence/exports.js";
import { copyToWorker } from "../../session-evidence/worker-copy.js";
import type { BridgeContext, BridgeSlice } from "./context.js";
import type { TurnTranscript } from "./emission.js";

/**
 * `session_export` and `session_export_fetch` for one turn (#2778). The
 * session and principal are this turn's; the calls name neither. Both go
 * through the store the HTTP routes use, so they share its slots, its limits
 * and its refusals, and an end of the turn stops them.
 */
export function createSessionExportSlice(
  ctx: Pick<
    BridgeContext,
    "host" | "turn" | "principalId" | "signal" | "sessionBinding" | "current"
  >,
  transcript: Pick<TurnTranscript, "collectedSessionId">,
): Partial<BridgeSlice<"exportSession" | "fetchSessionExport">> {
  const { host, turn, principalId, signal, sessionBinding } = ctx;
  const { sessionExports } = host;
  if (!sessionExports) return {};

  /** The turn's own conversation, once the store's owner check can find it. */
  const requester = async (): Promise<ExportRequester> => {
    // A new conversation is stored under its id while the turn already runs.
    await waitWhile(
      () => !!sessionBinding.pending && ctx.current(),
      () => sessionBinding.pending!,
      signal,
      Date.now() + STORAGE_SETTLEMENT_MS,
    );
    const sessionId = transcript.collectedSessionId ?? turn.sessionId;
    if (!sessionId) throw new Error("This conversation has no stored record to export yet.");
    return { surface: "bridge", principalId, sessionId };
  };
  const refused = (refusal: SessionExportCopyRefusal) => ({
    status: "refused" as const,
    refusal: { ...refusal },
    message: describeSessionExportRefusal(refusal, {
      allowances: sessionExports.limits().effectiveMaxSizeAllowances,
    }).text,
  });

  return {
    exportSession: async () => {
      const prepared = await sessionExports.prepare(await requester(), signal);
      return "refused" in prepared ? refused(prepared.refused) : answer(prepared, refused);
    },
    fetchSessionExport: async (exportId, turnTemp) => {
      const copy = await copyToWorker(
        sessionExports,
        await requester(),
        exportId,
        turnTemp,
        signal,
      );
      return "complete" in copy
        ? { status: "complete", ...copy.complete }
        : { ...refused(copy.refused), ...(copy.residual ? { residual: copy.residual } : {}) };
    },
  };
}

function answer(
  { id, sessionId, artifact, outcome, state }: SessionExportStatus,
  refused: (refusal: SessionExportCopyRefusal) => SessionExportPayload,
): SessionExportPayload {
  if (state !== "ready" || !artifact) return refused(outcome ?? { code: "expired", retry: false });
  const { filename, bytes, sha256, expiresAt, coverage } = artifact;
  return {
    status: "ready",
    sessionId,
    exportId: id,
    filename,
    bytes,
    sha256,
    expiresAt,
    coverage: {
      retained: coverage.retained,
      records: coverage.records,
      omissions: coverage.omissions.map((omission) => ({ ...omission })),
      gaps: coverage.gaps.kinds.map((gap) => ({ ...gap })),
      trailingPartial: coverage.trailingPartial,
      subordinateFiles: coverage.subordinateFiles,
    },
  };
}
