/** Composer mutations share one FIFO channel; reads stay on the app connection. */
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import { logPoolCorrection, type PoolCorrection } from "../attachments/store.js";
import {
  procedureCaller,
  registerWireErrors,
  trackedCaller,
  type SqliteWriter,
} from "../db/write-worker.js";
import { DraftAuthError, DraftError } from "./errors.js";
import {
  createDraftStore,
  DRAFT_WRITE_METHODS,
  type AwaitableDraftStore,
  type DraftStoreOptions,
  type DraftWrite,
} from "./store.js";

/**
 * What a write that first repaired the pool's total sends back: its value in this envelope, or its refusal with the
 * same field. The repair committed either way, and only this side has a log (#6886). JSON, as an error crosses the
 * thread with primitive fields only.
 */
interface Repaired {
  poolCorrection: string;
  value?: unknown;
}
const repaired = (reply: unknown): reply is Repaired =>
  typeof reply === "object" && reply !== null && "poolCorrection" in reply;

export const url = import.meta.url;
export function setup(
  db: Database,
  options: { limits?: DraftStoreOptions["limits"]; attachmentPoolBytes?: number },
) {
  let at: number | undefined;
  let corrected: PoolCorrection | undefined;
  const store = createDraftStore(db, {
    ...options,
    now: () => at ?? Date.now(),
    onPoolCorrected: (correction) => (corrected = correction),
  });
  return {
    write(method: DraftWrite, args: unknown[], clock?: number) {
      at = clock;
      corrected = undefined;
      const envelope = () => ({ poolCorrection: JSON.stringify(corrected) });
      try {
        const value: unknown = Reflect.apply(store[method], store, args);
        return corrected ? { ...envelope(), value } : value;
      } catch (error) {
        if (corrected && error instanceof Error) Object.assign(error, envelope());
        throw error;
      }
    },
  };
}
registerWireErrors({
  DraftError: (error) =>
    new DraftError(
      error.fields.status as DraftError["status"],
      JSON.parse(error.fields.bodyJson as string),
    ),
  DraftAuthError: () => new DraftAuthError(),
});
export function createDraftWrites(
  db: Database,
  options: DraftStoreOptions,
  writer: SqliteWriter,
  log?: Logger,
): AwaitableDraftStore {
  const reads = createDraftStore(db, options);
  const report = ({ poolCorrection }: Repaired) =>
    logPoolCorrection(log, JSON.parse(poolCorrection) as PoolCorrection, "write");
  const answered = (reply: unknown) => {
    if (!repaired(reply)) return reply;
    report(reply);
    return reply.value;
  };
  const refused = (error: unknown): never => {
    if (repaired(error)) {
      report(error);
      delete (error as Partial<Repaired>).poolCorrection;
    }
    throw error;
  };
  const call = procedureCaller(
    db,
    { url, setup },
    {
      limits: options.limits,
      ...(options.attachmentPoolBytes !== undefined
        ? { attachmentPoolBytes: options.attachmentPoolBytes }
        : {}),
    },
    writer,
  );
  // A refused mutation must not poison later reads. FIFO means the last
  // submitted reply also settles all earlier mutations on this channel.
  const writes = trackedCaller((...write: Parameters<typeof call>) =>
    call(...write).then(answered, refused),
  );
  const forwarded = Object.fromEntries(
    DRAFT_WRITE_METHODS.map((method) => [
      method,
      (...args: unknown[]) => writes.call("write", method, args, options.now?.()),
    ]),
  ) as Pick<AwaitableDraftStore, DraftWrite>;
  return {
    limits: reads.limits,
    list: reads.list,
    get: reads.get,
    attachmentPoolBytes: reads.attachmentPoolBytes,
    attachments: reads.attachments,
    attachmentRef: reads.attachmentRef,
    photoSetsUnchanged: reads.photoSetsUnchanged,
    sentCopy: reads.sentCopy,
    attachmentReferenced: reads.attachmentReferenced,
    attachmentUploadedBy: reads.attachmentUploadedBy,
    attachmentInventory: reads.attachmentInventory,
    attachmentReads: reads.attachmentReads,
    photoSetReopens: reads.photoSetReopens,
    photoSet: reads.photoSet,
    photos: reads.photos,
    sheets: reads.sheets,
    ...forwarded,
    settled: writes.settled,
  };
}
