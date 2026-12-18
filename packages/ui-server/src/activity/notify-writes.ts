/**
 * The Activity notifier and push delivery bookkeeping off the event loop
 * (#2850). The hosted server's notifier tick (intent detection under its
 * cursor, the stuck-run watchdog) and the writes push delivery makes
 * (delivery status, a subscription's `last_used_at`, a gone subscription)
 * commit on the `ui.db` write worker at `synchronous=FULL`. The tick runs the
 * same notifier against the write connection, with who is watching taken
 * where the tick was submitted; its log records come back to the app's log.
 * A question waiting for its answer (#6495) commits there too, with who is
 * watching taken where it deferred.
 * Reads (the inbox, the pending queue) stay on the app connection.
 */
import type { Database } from "bun:sqlite";
import type { LogRecord, Logger } from "@opentelemetry/api-logs";

import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { createActivityNotifier, type ActivityNotifier } from "./notify.js";
import { createActivityStore } from "./store.js";

export const url = import.meta.url;

/** Who was watching when a tick was submitted: `ActivityStream.isWatched`, as data. */
export interface WatchedScopes {
  index: boolean;
  runs: string[];
  sessions: string[];
}

export function watchedBy(scopes: WatchedScopes) {
  return (scope: { runId?: string; sessionId?: string }) =>
    scopes.index ||
    (scope.runId !== undefined && scopes.runs.includes(scope.runId)) ||
    (scope.sessionId !== undefined && scopes.sessions.includes(scope.sessionId));
}

export function setup(db: Database) {
  let watched: WatchedScopes = { index: false, runs: [], sessions: [] };
  const records: LogRecord[] = [];
  // Reads only: the notifier joins terminal changes and stuck runs on this connection.
  const notifier = createActivityNotifier({
    db,
    store: createActivityStore(db),
    isWatched: (scope) => watchedBy(watched)(scope),
    log: {
      emit: (record: LogRecord) => {
        records.push(record);
      },
    } as unknown as Logger,
  });
  return {
    tick(now: number, scopes: WatchedScopes) {
      watched = scopes;
      try {
        notifier.tick(now);
      } finally {
        watched = { index: false, runs: [], sessions: [] };
      }
      return records.splice(0);
    },
    questionWaiting(
      input: { sessionId: string; turnId: string },
      now: number,
      scopes: WatchedScopes,
    ) {
      watched = scopes;
      try {
        notifier.questionWaiting(input, now);
      } finally {
        watched = { index: false, runs: [], sessions: [] };
      }
      return records.splice(0);
    },
    markDelivered: (id: number, status: "sent" | "send_failed", pushCount?: number) =>
      notifier.markDelivered(id, status, pushCount),
    acknowledge: (id: number, version?: number) => notifier.acknowledge(id, version),
    acknowledgeAll: () => notifier.acknowledgeAll(),
    pruneAcknowledged: (olderThanMs: number) => notifier.pruneAcknowledged(olderThanMs),
    touchSubscription(endpoint: string, at: number, principalId?: string) {
      if (principalId === undefined)
        db.query("UPDATE push_subscriptions SET last_used_at = ? WHERE endpoint = ?").run(
          at,
          endpoint,
        );
      else
        db.query(
          "UPDATE push_subscriptions SET last_used_at = ? WHERE endpoint = ? AND principal_id = ?",
        ).run(at, endpoint, principalId);
    },
    dropSubscription(endpoint: string) {
      db.query("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
    },
  };
}

/** Push delivery's subscription bookkeeping; each settles once committed. */
export interface PushWrites {
  touch(endpoint: string, at: number, principalId?: string): Promise<void>;
  drop(endpoint: string): Promise<void>;
}

/**
 * The hosted server's notifier: reads on `db`, every write on `writer`. A
 * tick that is still committing is not submitted again; the next one runs
 * after it.
 */
export function createOffloopNotifier(
  db: Database,
  writer: SqliteWriter,
  options: { watched: () => WatchedScopes; log?: Logger },
): { notifier: ActivityNotifier; push: PushWrites } {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  const reads = createActivityNotifier({
    db,
    store: createActivityStore(db),
    isWatched: () => false,
    log: options.log,
  });
  let ticking: Promise<void> | undefined;
  const failed = (error: unknown) =>
    options.log?.emit({
      severityText: "WARN",
      body: "notifier tick failed",
      attributes: { error: error instanceof Error ? error.message : String(error) },
    });
  const questionFailed = (error: unknown) =>
    options.log?.emit({
      severityText: "WARN",
      body: "question notification failed",
      attributes: { error: error instanceof Error ? error.message : String(error) },
    });
  const notifier: ActivityNotifier = {
    tick(now) {
      if (ticking) return ticking;
      ticking = call("tick", now ?? Date.now(), options.watched())
        .then((records) => {
          for (const record of records) options.log?.emit(record);
        }, failed)
        .finally(() => {
          ticking = undefined;
        });
      return ticking;
    },
    // Who watches the chat is taken now, where the question deferred.
    questionWaiting: (input, now) =>
      call("questionWaiting", input, now ?? Date.now(), options.watched()).then((records) => {
        for (const record of records) options.log?.emit(record);
      }, questionFailed),
    inbox: (limit) => reads.inbox(limit),
    pending: (limit) => reads.pending(limit),
    markDelivered: (id, status, pushCount) => call("markDelivered", id, status, pushCount),
    acknowledge: (id, version) => call("acknowledge", id, version),
    acknowledgeAll: () => call("acknowledgeAll"),
    pruneAcknowledged: (olderThanMs) => call("pruneAcknowledged", olderThanMs),
  };
  const push: PushWrites = {
    touch: (endpoint, at, principalId) => call("touchSubscription", endpoint, at, principalId),
    drop: (endpoint) => call("dropSubscription", endpoint),
  };
  return { notifier, push };
}
