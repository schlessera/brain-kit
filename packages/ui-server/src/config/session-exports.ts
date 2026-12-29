import { z } from "zod";
import {
  DEFAULT_EVIDENCE_POLICY,
  EXPORT_METADATA_BYTES,
  type EvidencePolicy,
} from "../session-evidence/policy.js";

const MIB = 1024 * 1024;

/** The host's own limits for session exports. Only trusted host configuration sets them. */
export interface SessionExportSettings {
  readonly policy: EvidencePolicy;
  /** The disk every export of this server's store may use together. */
  readonly poolBytes: number;
  /** From the end of validation; never extended. */
  readonly ttlMs: number;
  readonly transfers: number;
  readonly transferMs: number;
}

const HOUR = 3_600;
const whole = (min: number, max: number, fallback: number) =>
  z.number().int().min(min).max(max).default(fallback);
const limitsSchema = z
  .strictObject({
    outputBytes: whole(MIB, 4_096 * MIB, DEFAULT_EVIDENCE_POLICY.outputBytes),
    sourceBytes: whole(MIB, 8_192 * MIB, DEFAULT_EVIDENCE_POLICY.sourceBytes),
    recordBytes: whole(64 * 1024, 256 * MIB, DEFAULT_EVIDENCE_POLICY.recordBytes),
    indexEntries: whole(1, 4_000_000, DEFAULT_EVIDENCE_POLICY.indexEntries),
    poolBytes: whole(MIB, 65_536 * MIB, 512 * MIB),
    ttlSeconds: whole(60, 24 * HOUR, HOUR),
    transfers: whole(1, 16, 2),
    transferSeconds: whole(60, 24 * HOUR, HOUR),
  })
  // One full-size export, and the smallest workspace grant beside it, must fit.
  .refine((limits) => limits.outputBytes + EXPORT_METADATA_BYTES + MIB <= limits.poolBytes, {
    path: ["poolBytes"],
    message: "must hold one export of outputBytes and 1.1 MiB beside it",
  });

/** Reads `BRAIN_UI_SESSION_EXPORT_LIMITS`. Throws, naming the field, so the server refuses to start. */
export function parseSessionExportSettings(json: string | undefined): SessionExportSettings {
  let value: unknown = {};
  try {
    if (json !== undefined) value = JSON.parse(json);
  } catch {
    throw new Error("BRAIN_UI_SESSION_EXPORT_LIMITS must be a JSON object.");
  }
  const parsed = limitsSchema.safeParse(value);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      ({ path, message }) => `${path.join(".") || "the value"}: ${message}`,
    );
    throw new Error(`BRAIN_UI_SESSION_EXPORT_LIMITS is not valid. ${problems.join("; ")}.`);
  }
  const { outputBytes, sourceBytes, recordBytes, indexEntries, poolBytes, transfers } = parsed.data;
  return {
    policy: { outputBytes, sourceBytes, recordBytes, indexEntries },
    poolBytes,
    ttlMs: parsed.data.ttlSeconds * 1_000,
    transfers,
    transferMs: parsed.data.transferSeconds * 1_000,
  };
}
