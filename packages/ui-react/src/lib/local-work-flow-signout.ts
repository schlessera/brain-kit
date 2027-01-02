import {
  boundStoredShares,
  clearBoundStoredShares,
} from "@schlessera/brain-ui-sdk/internal/client";
import type { BrainUiRoot, BrainUiServices } from "../root.js";
import { verifiedLogin } from "../ws-client/startup.js";
import { accountPartition } from "./local-partitions-types.js";
import { hasContent } from "../stores/draft-state.js";
import { disposePhotos, unstoredCount } from "./draft-photos.js";
import { disposeTracks, stagedTrackCount } from "./draft-tracks.js";
import type { SignOutLoss } from "./local-work-flow.js";

export type PeerWork = { drafts: string[]; tracks: number; photos: number; review: boolean };

/** Every draft with something in it, those of an earlier login too: a sign-out loses them all. */
export const heldDraftIds = (root: BrainUiServices): string[] => {
  const state = root.stores.drafts.getState();
  return [state, ...Object.values(state.parked)]
    .flatMap(({ drafts }) => Object.values(drafts))
    .filter(hasContent)
    .map((draft) => draft.draftId);
};

export async function computeSignOutLoss(
  root: BrainUiRoot,
  presencePrefix: (key: string) => string,
  presenceId: string,
  peerInventory: (
    account: string,
    peers: string[],
  ) => Promise<{ values: PeerWork[]; complete: boolean }>,
): Promise<SignOutLoss> {
  const account = root.stores.connection.getState().accountKey;
  const epoch = root.authLock.epoch();
  const result: SignOutLoss = {
    account,
    epoch,
    recordings: 0,
    bytes: 0,
    transcripts: 0,
    accepted: 0,
    drafts: 0,
    tracks: 0,
    photos: 0,
    shares: 0,
    review: false,
    unassigned: 0,
    unknown: false,
    otherTabs: false,
    otherUnknown: false,
  };
  const ids = new Set<string>();
  const shares = new Set<string>();
  if (account && typeof indexedDB !== "undefined") {
    try {
      for (const row of await boundStoredShares(account)) shares.add(row.id);
    } catch {
      result.unknown = true;
    }
  }
  if (account && root.partitions) {
    try {
      const locks = await navigator.locks.query();
      const peers = [
        ...new Set(
          [...(locks.held ?? []), ...(locks.pending ?? [])].flatMap((lock) =>
            lock.name?.startsWith(presencePrefix(account)) &&
            lock.name !== `${presencePrefix(account)}${presenceId}`
              ? [lock.name.slice(presencePrefix(account).length)]
              : [],
          ),
        ),
      ];
      const inventory = await peerInventory(account, peers);
      for (const peer of inventory.values) {
        for (const id of peer.drafts) ids.add(id);
        result.tracks += peer.tracks;
        result.photos += peer.photos;
        result.review ||= peer.review;
        if (peer.drafts.length || peer.tracks || peer.photos || peer.review)
          result.otherTabs = true;
      }
      result.otherUnknown = !inventory.complete;
      result.otherTabs ||= result.otherUnknown;
    } catch {
      result.otherTabs = true;
      result.otherUnknown = true;
    }
  }
  if (root.partitions) {
    const accountId = account ? accountPartition(account) : null;
    let snapshot: Awaited<ReturnType<typeof root.partitions.snapshot>> = [];
    try {
      snapshot = await root.partitions.snapshot(["unassigned", ...(accountId ? [accountId] : [])]);
    } catch {
      const cleared = accountId
        ? await root.partitions.isSignOutCleared(accountId).catch(() => false)
        : false;
      result.unknown ||= !cleared;
      try {
        snapshot = await root.partitions.snapshot(["unassigned"]);
      } catch {
        result.unknown = true;
      }
    }
    result.unassigned = snapshot.filter(
      (row) => row.partition === "unassigned" && row.key.startsWith("recording:index:"),
    ).length;
    const records = snapshot.filter((row) => row.partition === accountId);
    for (const { key, value } of records) {
      if (key.startsWith("share:review:")) shares.add(key.slice("share:review:".length));
      const row = value as {
        state?: string;
        bytes?: number;
        transcript?: string;
        draftId?: string;
        text?: string;
        attachments?: unknown[];
        reviewText?: string;
      };
      if (key.startsWith("recording:index:")) {
        if (
          row.state === "accepted" ||
          records.some(
            (r) => r.key === `recording:accepted:${key.slice("recording:index:".length)}`,
          )
        )
          result.accepted++;
        else {
          result.recordings++;
          if (row.transcript !== undefined) result.transcripts++;
          result.bytes += typeof row.bytes === "number" ? row.bytes : 0;
        }
      }
      if (key.includes("/draft/") && row.draftId && (row.text?.trim() || row.attachments?.length))
        ids.add(row.draftId);
      if ((key.endsWith("/context") || key.includes("/context/")) && row.reviewText?.trim())
        result.review = true;
    }
  }
  if (root.stores.connection.getState().accountKey !== account || root.authLock.epoch() !== epoch)
    throw new Error("Sign-in changed. Sign in again before signing out.");
  // Inventory reads and peer replies yield. Count live work at the final
  // synchronous boundary, including ASR partials that are never persisted.
  for (const id of heldDraftIds(root)) ids.add(id);
  result.tracks += stagedTrackCount(root);
  result.photos += unstoredCount(root);
  const voice = root.stores.voice.getState();
  result.review ||= [voice.reviewText, voice.finalText, voice.partial].some(
    (text) => !!text.trim(),
  );
  result.drafts = ids.size;
  result.shares = shares.size;
  return result;
}

export async function performSignOut(
  root: BrainUiRoot,
  loss: SignOutLoss,
  alsoUnassigned: boolean,
  canNavigate: () => boolean,
  setNotice: (notice: string) => void,
  writeNotice: (notice: string) => boolean,
): Promise<void> {
  let failed = false;
  // Read it first: the lock can end this page's login during the request.
  const login = verifiedLogin(root)?.principal;
  try {
    await root.partitions?.ensureLoaded?.();
    let bound: Awaited<ReturnType<typeof boundStoredShares>> = [];
    try {
      if (loss.account && typeof indexedDB !== "undefined")
        bound = await boundStoredShares(loss.account);
    } catch {
      failed = true;
    }
    const generations = [
      ...new Set([
        ...bound.map((row) => row.generation),
        ...(loss.account && root.partitions
          ? [root.partitions.writerGeneration(accountPartition(loss.account))]
          : []),
      ]),
    ];
    const clearAccount = loss.account
      ? root.partitions?.prepareSignOut(accountPartition(loss.account))
      : undefined;
    try {
      if (loss.account && typeof indexedDB !== "undefined")
        await clearBoundStoredShares(loss.account, generations);
    } catch {
      failed = true;
    }
    await root.localWork?.quiesce();
    if (loss.account) {
      if (root.recordings)
        await root.recordings.clearForSignOut(
          accountPartition(loss.account),
          alsoUnassigned,
          clearAccount,
        );
      else await clearAccount?.();
    }
  } catch {
    failed = true;
  }
  // Clearing failure is reported after sign-out, never a veto on logout.
  let ended = true;
  try {
    await root.api.logout();
  } catch {
    failed = true;
    ended = false;
  }
  try {
    // A login the host did not end may be a newer one from another tab.
    await root.answers.logout(ended, login);
  } catch {
    failed = true;
  }
  // Remove their guards against leaving before the authorized reload.
  disposeTracks(root);
  disposePhotos(root);
  let count: number | null = null;
  try {
    count = root.partitions
      ? (await root.partitions.open("unassigned").list("recording:index:")).length
      : 0;
  } catch {
    failed = true;
  }
  const notice = [
    count ? `${count} recordings not linked to any account are still on this device.` : "",
    failed
      ? "Sign-out was attempted, but local work or the server session could not be completely cleared. Local work may still be on this device."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  setNotice(notice);
  if (!canNavigate()) return;
  if (!writeNotice(notice) && notice) window.alert(notice);
  window.location.reload();
}
