import type {
  SessionExportRefusal,
  SessionExportRefusalCode,
} from "@schlessera/brain-ui-sdk/protocol";

/** Refuses the whole export. Carries sizes and names only, never a source value. */
export class EvidenceRefused extends Error {
  constructor(readonly refusal: SessionExportRefusal) {
    super(`session evidence export refused: ${refusal.code}`);
    this.name = "EvidenceRefused";
  }
}

export function refuse(
  code: SessionExportRefusalCode,
  details: Omit<SessionExportRefusal, "code" | "retry"> & { retry?: boolean } = {},
): never {
  throw new EvidenceRefused({ code, retry: false, ...details });
}
