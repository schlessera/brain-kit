/**
 * A real export store over fictional sessions (#2777): real files, the real
 * ledger, a clock the test moves, and a transcript source the test can hold.
 */
import { existsSync, readdirSync } from "node:fs";
import type { SessionExportStatus } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../../tests/helpers/until";
import type {
  ExportClock,
  ExportRefused,
  ExportRequester,
  ExportTransfer,
} from "../../src/session-evidence/exports.js";
import { SessionExports, type SessionExportsOptions } from "../../src/session-evidence/exports.js";
import { EXPORT_METADATA_BYTES } from "../../src/session-evidence/policy.js";
import type { SessionExportSettings } from "../../src/config/session-exports.js";
import {
  claudeLine,
  EVIDENCE_SESSION,
  EvidenceHost,
  evidenceStream,
  lines,
} from "./evidence-fixture.js";

export const MIB = 1024 * 1024;
/** What one preparation reserves under `SETTINGS`. */
export const RESERVED = MIB + EXPORT_METADATA_BYTES;
export const SETTINGS: SessionExportSettings = {
  policy: { outputBytes: MIB, sourceBytes: 4 * MIB, recordBytes: 256 * 1024, indexEntries: 1_000 },
  poolBytes: 16 * MIB,
  ttlMs: 60_000,
  transfers: 2,
  transferMs: 90_000,
};
export const TELEMACHUS: ExportRequester = {
  surface: "api",
  principalId: "telemachus",
  sessionId: EVIDENCE_SESSION,
};

export class ManualClock implements ExportClock {
  private readonly timers = new Set<{ at: number; work: () => void }>();
  constructor(private time = Date.parse("2026-07-12T09:00:00Z")) {}
  now(): number {
    return this.time;
  }
  after(ms: number, work: () => void): () => void {
    const timer = { at: this.time + ms, work };
    this.timers.add(timer);
    return () => this.timers.delete(timer);
  }
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = [...this.timers].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers.delete(due);
      this.time = due.at;
      due.work();
    }
    this.time = end;
  }
}

/** A transcript whose reading the test can hold back, and the count of how often one was asked for. */
export class HeldSource {
  opened = 0;
  /** The backend keeps no transcript for the session. */
  missing = false;
  text: string = lines([
    claudeLine("user", "u1", null, 1, "How many ships lie at Ithaca?"),
    claudeLine("assistant", "a1", "u1", 2, "Twelve, and one needs a mast."),
  ]);
  private gate: Promise<void> | undefined;
  release: () => void = () => {};
  hold(): void {
    this.gate = new Promise((resolve) => (this.release = resolve));
  }
  readonly backend = {
    id: "claude",
    openEvidence: async (_id: string, signal?: AbortSignal) => {
      this.opened++;
      if (this.missing) return null;
      const stopped = new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      await Promise.race([this.gate, stopped]);
      return evidenceStream(this.text);
    },
  };
}

export class ExportsHost {
  readonly host = new EvidenceHost();
  readonly clock = new ManualClock();
  readonly source = new HeldSource();
  readonly log: string[] = [];
  readonly refused = new Set<string>();
  private readonly services: SessionExports[] = [];

  get store(): string {
    return `${this.host.dbPath}.exports`;
  }
  /** Export files in the store: not its ledger, locks or gate. */
  files(): string[] {
    return existsSync(this.store)
      ? readdirSync(this.store).filter((name) => /\.(part|work|jsonl)$/.test(name))
      : [];
  }
  service(
    settings: Partial<SessionExportSettings> = {},
    options: Partial<SessionExportsOptions> = {},
  ): SessionExports {
    const service = new SessionExports({
      dbPath: this.host.dbPath,
      settings: { ...SETTINGS, ...settings },
      authorize: ({ principalId }) => !this.refused.has(principalId),
      backend: async () => this.source.backend,
      sqlite: () => ({
        version: "3.45.0",
        sourceId: null,
        octetLength: "supported",
        checkedAt: "",
      }),
      clock: this.clock,
      log: (message) => this.log.push(message),
      ...options,
    });
    this.services.push(service);
    return service;
  }
  /** Starts an export and waits until it is over. */
  async finish(service: SessionExports, requester = TELEMACHUS): Promise<SessionExportStatus> {
    return this.settled(service, admitted(service.start(requester)).id, requester);
  }
  async settled(
    service: SessionExports,
    id: string,
    requester = TELEMACHUS,
  ): Promise<SessionExportStatus> {
    await until(
      () => stateOf(service, requester, id)?.state !== "preparing",
      () => `the export to end: ${JSON.stringify([service.status(requester, id), this.log])}`,
    );
    return stateOf(service, requester, id)!;
  }
  async close(): Promise<void> {
    this.source.release();
    for (const service of this.services) await service.close();
    this.host.close();
  }
}

export function admitted(result: SessionExportStatus | ExportRefused): SessionExportStatus {
  if ("refused" in result) throw new Error(`refused: ${JSON.stringify(result.refused)}`);
  return result;
}
/** The row this requester reads, where the store must be able to answer. */
export function stateOf(
  service: SessionExports,
  requester: ExportRequester,
  id: string,
): SessionExportStatus | null {
  const status = service.status(requester, id);
  return status && admitted(status);
}
export const refusedCode = (result: object | null): string | undefined =>
  (result as Partial<ExportRefused> | null)?.refused?.code;
export async function opened(
  result: Promise<ExportTransfer | ExportRefused | null>,
): Promise<ExportTransfer> {
  const transfer = await result;
  if (!transfer || "refused" in transfer) throw new Error(`refused: ${JSON.stringify(transfer)}`);
  return transfer;
}
