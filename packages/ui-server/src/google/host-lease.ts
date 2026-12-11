/**
 * The host instance lease (#5604). A host does not hold `ui.db` alone: an old
 * and a new host overlap during a deploy, and both must run, so there is no
 * file lock. Each running host keeps one `google_host_leases` row under its
 * host epoch, the random id it makes at start (`googleEpoch`,
 * `packages/ui-server/src/app.ts`): written before its start settles
 * anything, renewed on a timer, and expired at a clean shutdown.
 *
 * Every row host start settles or drops names the host whose work it is in
 * its `host_epoch`: a prepared or undoing Gmail inverse, a send lock, a
 * session allowance, a read grant. Host start touches only the rows whose
 * host epoch holds no live lease ({@link leaseLapsed}): its host stopped, or
 * the row was written before the lease and names none.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";

/**
 * How often a running host renews its lease. One small write; twice a minute
 * is nothing beside the host's other writes.
 */
export const GOOGLE_HOST_LEASE_RENEW_MS = 30_000;
/**
 * How long a lease lasts past its last renewal: ten renewals. A host whose
 * event loop stalls (a long synchronous step, a garbage-collection pause, a
 * starved container) misses renewals; only a stall of five minutes lets
 * another host's start take its rows, and what that start does to them ends
 * the running work unknown or refused, never repeated. Short enough that the
 * rows a crashed host left are settled by any host start five minutes later.
 */
export const GOOGLE_HOST_LEASE_TTL_MS = 5 * 60_000;

/**
 * SQL true when `column`, a row's host epoch, holds no live lease at the
 * statement's one bound time: its host stopped or lapsed, or the row predates
 * the lease (NULL, or an epoch that never had one). Binds that time once.
 */
export const leaseLapsed = (column: string) =>
  `(${column} IS NULL OR ${column} NOT IN (SELECT host_epoch FROM google_host_leases WHERE expires_at>?))`;

const epoch = z.string().min(1).max(2048);
const clock = z.number().int().nonnegative();

export const url = import.meta.url;
export function setup(db: Database) {
  const write = (hostEpoch: string, now: number) =>
    db
      .query(`INSERT INTO google_host_leases (host_epoch,started_at,heartbeat_at,expires_at) VALUES (?,?,?,?)
        ON CONFLICT(host_epoch) DO UPDATE SET heartbeat_at=excluded.heartbeat_at, expires_at=excluded.expires_at`)
      .run(hostEpoch, now, now, now + GOOGLE_HOST_LEASE_TTL_MS);
  return {
    /**
     * Host start, before it settles or drops anything: this host's live
     * lease. A lapsed lease protects nothing, as an absent one does not, so
     * the rows of lapsed leases go, and the table holds the running hosts.
     */
    acquireHostLease: (raw: string, now: number): void =>
      db
        .transaction(() => {
          const hostEpoch = epoch.parse(raw);
          clock.parse(now);
          db.query("DELETE FROM google_host_leases WHERE expires_at<=?").run(now);
          write(hostEpoch, now);
        })
        .immediate(),
    /**
     * Extends the lease from `now`. Answers the expiry it had before, null
     * when it had none: a lease that lapsed before its renewal may have had
     * its rows settled or dropped by another host's start meanwhile.
     */
    renewHostLease: (raw: string, now: number): number | null =>
      db
        .transaction(() => {
          const hostEpoch = epoch.parse(raw);
          clock.parse(now);
          const held = db
            .query("SELECT expires_at FROM google_host_leases WHERE host_epoch=?")
            .get(hostEpoch) as { expires_at: number } | null;
          write(hostEpoch, now);
          return held?.expires_at ?? null;
        })
        .immediate(),
    /** A clean shutdown: the lease expires now, so the next host start settles what this host left. */
    releaseHostLease: (raw: string, now: number): void =>
      db
        .transaction(() => {
          const hostEpoch = epoch.parse(raw);
          clock.parse(now);
          db.query(
            "UPDATE google_host_leases SET expires_at=min(expires_at,?) WHERE host_epoch=?",
          ).run(now, hostEpoch);
        })
        .immediate(),
  };
}

/** The lease of the host whose epoch is `hostEpoch`. Every procedure takes the caller's clock. */
export function createGoogleHostLease(db: Database, hostEpoch: string, writer?: SqliteWriter) {
  epoch.parse(hostEpoch);
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  return {
    hostEpoch,
    acquire: (now: number) => call("acquireHostLease", hostEpoch, now),
    renew: (now: number) => call("renewHostLease", hostEpoch, now),
    release: (now: number) => call("releaseHostLease", hostEpoch, now),
  };
}
export type GoogleHostLease = ReturnType<typeof createGoogleHostLease>;
