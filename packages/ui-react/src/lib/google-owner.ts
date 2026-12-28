import { visibleTimeout } from "./visible-timeout.js";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { BrainUiRoot } from "../root.js";
import { useBrainUiRoot, useRootStore } from "../root-context.js";

/*
 * Whether the signed-in viewer is the brain's Google owner, as this client
 * knows it (#5599 item 24). It is the signal Settings › Google draws its
 * section by (`GoogleSection`, `components/settings/google-section.tsx`):
 * `GET /api/google/status`, an owner-only read that never reaches Google.
 * 401, 403 and 404 (not the owner, or a host without Google) mean no; any
 * other answer means yes, as Settings draws its section for it (with Try
 * again when the read failed). Until an answer comes, it is not known.
 *
 * One answer per root and sign-in (the auth lock's epoch), read while
 * something that needs it is shown, one read at a time. An answer holds for
 * the socket it was read on: a new socket (`socketOpens`) reads it again,
 * and the last answer stands until the new one comes, so a known owner's
 * list stays drawn meanwhile. A new chat alone reads only an answer not yet
 * known.
 *
 * A read is over at its deadline whatever its request does: it is cancelled
 * and its answer, should one come later, is dropped. A read that fails to
 * reach the host or misses its deadline leaves the answer as it was (unknown,
 * or the last one) and is read again on a bounded backoff (`RETRY_MS`), only
 * while something still wants the answer. When nothing does (the last
 * consumer gone, or no longer wanting it, or signed out), the read in flight
 * is cancelled and no timer is left. A new sign-in starts unknown, with the
 * backoff from its first step, and an answer for an earlier one is dropped.
 */

/** Not the Google owner, or a host without Google: Settings › Google hides its section for these too. */
const NOT_OWNER = new Set([401, 403, 404]);
/** How long a read may take before it is over: cancelled, its answer dropped, and read again on the backoff. */
const READ_DEADLINE_MS = 10_000;
/** How long to wait after each failed read in a row before the next: 2 s, 5 s, 15 s, then every minute. */
const RETRY_MS = [2_000, 5_000, 15_000, 60_000] as const;

/** One read in flight. Only the record's current read may say what it found. */
interface Read {
  controller: AbortController;
  deadline: ReturnType<typeof setTimeout>;
  /** The socket it was read on. */
  socket: number;
}

interface Known {
  /** The sign-in this answer belongs to. */
  epoch: number;
  owner: boolean | null;
  /** The socket the answer was read on; -1 before any answer. */
  socket: number;
  read: Read | null;
  /** Failed reads in a row for this sign-in: the backoff's step. */
  failures: number;
  /** The backoff's next read. */
  retry: (() => void) | null;
  /** Mounted consumers that want the answer. */
  wanting: number;
  listeners: Set<() => void>;
}

const known = new WeakMap<BrainUiRoot, Known>();

const signedIn = (root: BrainUiRoot) => root.authLock.state.getState().phase === "active";
const socketNow = (root: BrainUiRoot) => root.stores.connection.getState().socketOpens;

/** Cancels the read in flight and the backoff's next read. */
function halt(record: Known): void {
  if (record.retry !== null) record.retry();
  record.retry = null;
  if (record.read) {
    clearTimeout(record.read.deadline);
    record.read.controller.abort();
    record.read = null;
  }
}

function knownFor(root: BrainUiRoot): Known {
  let record = known.get(root);
  if (!record) {
    record = {
      epoch: root.authLock.epoch(),
      owner: null,
      socket: -1,
      read: null,
      failures: 0,
      retry: null,
      wanting: 0,
      listeners: new Set(),
    };
    known.set(root, record);
  }
  // A new sign-in: nothing said or read for an earlier one applies.
  if (record.epoch !== root.authLock.epoch()) {
    halt(record);
    record.epoch = root.authLock.epoch();
    record.owner = null;
    record.socket = -1;
    record.failures = 0;
  }
  return record;
}

/** What this root knows now: null while signed out, unknown, or read for an earlier sign-in. */
function ownerNow(root: BrainUiRoot): boolean | null {
  const record = known.get(root);
  return signedIn(root) && record?.epoch === root.authLock.epoch() ? record.owner : null;
}

/**
 * Reads the status if something wants it and this socket has no answer yet,
 * unless a read is in flight or the backoff is waiting. Stops everything when
 * nothing wants it. Never throws.
 */
function drive(root: BrainUiRoot): void {
  const record = knownFor(root);
  if (record.wanting === 0 || !signedIn(root)) return halt(record);
  if (record.read || record.retry !== null) return;
  if (record.owner !== null && record.socket === socketNow(root)) return;
  const read: Read = {
    controller: new AbortController(),
    deadline: setTimeout(() => over(root, read, null), READ_DEADLINE_MS),
    socket: socketNow(root),
  };
  record.read = read;
  void root
    .request(`${root.apiBase()}/google/status`, {
      cache: "no-store",
      credentials: "include",
      signal: read.controller.signal,
    })
    .then(
      (response) => {
        void response.body?.cancel().catch(() => {});
        return !NOT_OWNER.has(response.status);
      },
      () => null,
    )
    .then((owner) => over(root, read, owner));
}

/** A read is over: answered (true or false), or failed (null). Only the record's current read counts. */
function over(root: BrainUiRoot, read: Read, owner: boolean | null): void {
  clearTimeout(read.deadline);
  // An earlier sign-in's read, or one already over (its deadline passed, or nothing wanted it): dropped.
  const record = knownFor(root);
  if (record.read !== read) return;
  record.read = null;
  if (owner === null) {
    read.controller.abort();
    record.failures++;
    if (record.wanting > 0 && signedIn(root))
      record.retry = visibleTimeout(
        () => {
          record.retry = null;
          drive(root);
        },
        RETRY_MS[Math.min(record.failures, RETRY_MS.length) - 1],
      );
    return;
  }
  record.failures = 0;
  record.owner = owner;
  record.socket = read.socket;
  for (const listener of [...record.listeners]) listener();
  // A socket opened while it was read: read again for that one.
  drive(root);
}

/**
 * Whether the viewer is the Google owner: true, false, or null while this
 * client does not know. While `wanted` holds, the status is read when it is
 * not known or a new socket opened since it was read, and on a bounded
 * backoff after a failed read; a change of `trigger` reads at once when the
 * answer is not known for this socket, even while the backoff waits.
 */
export function useGoogleOwner(wanted: boolean, trigger?: unknown): boolean | null {
  const root = useBrainUiRoot();
  const subscribe = useCallback(
    (listener: () => void) => {
      const record = knownFor(root);
      record.listeners.add(listener);
      const unwatch = root.authLock.state.subscribe(listener);
      return () => {
        record.listeners.delete(listener);
        unwatch();
      };
    },
    [root],
  );
  const owner = useSyncExternalStore(subscribe, () => ownerNow(root));
  // The sign-in as it is now: a new one, or a return to active, reads again.
  const signIn = useSyncExternalStore(subscribe, () =>
    signedIn(root) ? root.authLock.epoch() : -1,
  );
  const socket = useRootStore("connection", (s) => s.socketOpens);
  // Counted before the read below runs; the last consumer to stop wanting it leaves no read and no timer.
  useEffect(() => {
    if (!wanted) return;
    const record = knownFor(root);
    record.wanting++;
    return () => {
      record.wanting--;
      if (record.wanting === 0) halt(record);
    };
  }, [root, wanted]);
  useEffect(() => {
    if (!wanted) return;
    const record = knownFor(root);
    // Asked now: the backoff's wait gives way to a read, unless one is in flight.
    if (!record.read && record.retry !== null) {
      record.retry();
      record.retry = null;
    }
    drive(root);
  }, [root, wanted, signIn, socket, trigger]);
  return wanted ? owner : null;
}
