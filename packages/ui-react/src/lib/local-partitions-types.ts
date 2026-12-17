export type PartitionId = `account:${string}` | "unassigned";

export class PartitionRefusedError extends Error {
  constructor(readonly partition: PartitionId) {
    super("This partition belongs to an account the client does not hold");
    this.name = "PartitionRefusedError";
  }
}

export type PartitionWrite = { put: string; value: unknown } | { delete: string };

export interface PartitionHandle {
  readonly id: PartitionId;
  /** Resolves once the transaction has committed. */
  put(key: string, value: unknown): Promise<void>;
  /** Several changes in one transaction; resolves once it has committed. */
  write(changes: readonly PartitionWrite[], signal?: AbortSignal): Promise<void>;
  /** @internal Read and plan writes synchronously inside one native transaction. */
  mutate<T>(
    prefix: string,
    update: (rows: Array<{ key: string; value: unknown }>) => {
      changes: readonly PartitionWrite[];
      result: T;
    },
    signal?: AbortSignal,
  ): Promise<T>;
  get(key: string): Promise<unknown>;
  /** Every record whose key starts with `prefix`. */
  list(prefix: string): Promise<Array<{ key: string; value: unknown }>>;
}

/** What a partition holds, without any of its content. */
export interface PartitionSize {
  partition: PartitionId;
  bytes: number;
  records: number;
}

export type WriterFence = { token: string; closed: boolean; predecessors?: string[] };

export interface LocalPartitions {
  /** The partition of the account the client holds now. Throws {@link PartitionRefusedError} when it holds none. */
  openAccount(): PartitionHandle;
  /** A handle on a named partition; every operation on it is checked. */
  open(id: PartitionId): PartitionHandle;
  /** @internal One native read transaction for the complete authorized loss inventory. */
  snapshot(
    ids: readonly PartitionId[],
  ): Promise<Array<{ partition: PartitionId; key: string; value: unknown }>>;
  /** Remove everything one partition holds. */
  clear(id: PartitionId): Promise<void>;
  /** @internal Fence old writers across tabs and return a fixed, authorized clear. */
  prepareSignOut(id: PartitionId): () => Promise<void>;
  /** @internal The native closed fence is an atomic receipt for whole-partition clearing. */
  isSignOutCleared(id: PartitionId): Promise<boolean>;
  /** @internal Called only after explicit sign-in verified the held account. */
  allowWritesAfterSignIn(key: string): Promise<void>;
  /** @internal Other roots stop capture and omit auth-expiry snapshots on intentional sign-out. */
  subscribeSignOut(
    fn: (id: PartitionId, closed: WriterFence, affectsWriter: boolean) => void,
  ): () => void;
  /** @internal An explicit capture or recovery action admits a fresh unassigned writer. */
  allowUnassignedAction(): Promise<string>;
  /** @internal Bind an asynchronous operation to its original writer generation. */
  writerGeneration(id: PartitionId): string;
  /** Each partition's aggregate size: no keys and no content. */
  sizes(prefix?: string): Promise<PartitionSize[]>;
  /** Atomically move named records; both partitions must be accessible. */
  move(from: PartitionId, to: PartitionId, keys: readonly string[]): Promise<void>;
  /** @internal Resolve once the backing IndexedDB module has loaded. */
  ensureLoaded?: () => Promise<void>;
}

export interface LocalPartitionOptions {
  /** The IndexedDB database: one per app origin, shared by every partition. */
  name: string;
  /** The account key the client holds now; null while it holds none. */
  heldAccountKey: () => string | null;
  factory?: IDBFactory;
  /** Asked once, on the first write, to keep the data; its answer is never presented as a guarantee. */
  persist?: () => void;
}

export function accountPartition(accountKey: string): PartitionId {
  return `account:${accountKey}`;
}
