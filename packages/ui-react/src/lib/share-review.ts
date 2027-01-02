import { bindStoredShare, pruneStoredShares } from "@schlessera/brain-ui-sdk/internal/client";
import { getShareStore, type StoredShare } from "@schlessera/brain-ui-sdk/share-target";
import { SHARE_STASH_TTL_MS } from "@schlessera/brain-ui-sdk/protocol";
import type { watchShareChanges } from "./share-changes.js";
import type { BrainUiRoot } from "../root.js";
import { accountPartition, type PartitionHandle } from "./local-partitions.js";

export const SHARE_REVIEW_PREFIX = "share:review:";
type ShareReview = { record: StoredShare; confirmed: boolean };

/** Several mounted consumers may share one root; ownership belongs to the root. */
export type ShareReviewSession = {
  account: string;
  consumers: number;
  controller: AbortController;
  announce?: ReturnType<typeof watchShareChanges>;
  owners: Map<string, () => void>;
  waiting: StoredShare | null;
  pending: Set<string>;
  activeUpload: { record: StoredShare; controller: AbortController; owner: AbortSignal } | null;
};
const sessions = new WeakMap<BrainUiRoot, ShareReviewSession>();

function stopSession(root: BrainUiRoot, session: ShareReviewSession): void {
  if (session.controller.signal.aborted) return;
  session.controller.abort();
  session.activeUpload?.controller.abort();
  for (const [id, release] of session.owners) {
    root.stores.share.getState().remove(id);
    release();
  }
  session.owners.clear();
  session.waiting = null;
  session.pending.clear();
  if (sessions.get(root) === session) root.stores.share.getState().setBusy(false);
}

export function acquireShareReviewSession(root: BrainUiRoot, account: string): ShareReviewSession {
  let session = sessions.get(root);
  if (session && session.account !== account) stopSession(root, session);
  if (!session || session.controller.signal.aborted) {
    session = {
      account,
      consumers: 0,
      controller: new AbortController(),
      owners: new Map(),
      waiting: null,
      pending: new Set(),
      activeUpload: null,
    };
    sessions.set(root, session);
  }
  session.consumers++;
  return session;
}

export function releaseShareReviewSession(
  root: BrainUiRoot,
  session: ShareReviewSession,
  owner: AbortSignal,
): void {
  if (session.activeUpload?.owner === owner) {
    session.waiting = session.activeUpload.record;
    session.activeUpload.controller.abort();
  }
  if (--session.consumers === 0) stopSession(root, session);
}

/** A native lock lives until unmount or tab termination, without a lease timer. */
export function holdShareReview(
  id: string,
  signal: AbortSignal,
  run: () => Promise<void>,
): Promise<void> {
  if (!navigator.locks)
    return Promise.reject(
      new Error(
        "This browser cannot safely recover shared content. The original is kept on this device.",
      ),
    );
  return navigator.locks.request(`brain-ui:share-review:${id}`, { signal }, async (lock) => {
    if (!lock || signal.aborted) return;
    await run();
  });
}

export function shareReviewPartition(root: BrainUiRoot): PartitionHandle {
  if (!root.partitions)
    throw new Error("Device storage is required to review shared content. The original is kept.");
  return root.partitions.openAccount();
}

/**
 * Resolves once the host has said whose account this login is. Until then
 * `accountKey` is the earlier login's, and a new share is not theirs.
 */
export function accountSettled(root: BrainUiRoot, signal: AbortSignal): Promise<void> {
  const { drafts } = root.stores;
  return new Promise((resolve) => {
    const settle = () => {
      if (drafts.getState().unverified && !signal.aborted) return;
      unsubscribe();
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const unsubscribe = drafts.subscribe(settle);
    signal.addEventListener("abort", settle);
    settle();
  });
}

/** Copy/commit before removing the worker original; the journal fences crashes. */
export async function recoverShareReview(
  root: BrainUiRoot,
  id: string,
): Promise<(ShareReview & { claimed: boolean }) | undefined> {
  const partition = shareReviewPartition(root);
  const account = root.stores.connection.getState().accountKey!;
  const generation = root.partitions!.writerGeneration(accountPartition(account));
  const epoch = root.authLock.epoch();
  const key = `${SHARE_REVIEW_PREFIX}${id}`;
  let review = (await partition.get(key)) as ShareReview | undefined;
  const claimed = !review;
  if (!review) {
    const current = () =>
      root.stores.connection.getState().accountKey === account &&
      !root.stores.drafts.getState().unverified;
    if (!current()) return;
    const record = await bindStoredShare(
      id,
      { account, generation },
      () =>
        current() &&
        root.authLock.epoch() === epoch &&
        root.partitions!.writerGeneration(accountPartition(account)) === generation,
    );
    if (!record) return;
    review = { record, confirmed: false };
    await partition.put(key, review);
  }
  // Also completes a transfer whose page died after the account write.
  await getShareStore().delete(id);
  if (Date.now() - review.record.receivedAt > SHARE_STASH_TTL_MS) {
    await partition.write([{ delete: key }]);
    return;
  }
  return { ...review, claimed };
}

export async function shareReviewIds(root: BrainUiRoot): Promise<string[]> {
  const partition = shareReviewPartition(root);
  await pruneStoredShares(getShareStore(), SHARE_STASH_TTL_MS);
  // A transfer writes its review before deleting the stash. Read the stash
  // first so a racing transfer cannot fall into a gap between the lists.
  const originals = await getShareStore().list();
  const rows = await partition.list(SHARE_REVIEW_PREFIX);
  return [
    ...new Set([
      ...rows.map((row) => row.key.slice(SHARE_REVIEW_PREFIX.length)),
      ...originals.map((row) => row.id),
    ]),
  ];
}
