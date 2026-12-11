import {
  logGoogleAllowanceVoids,
  reportGoogleAllowanceVoidsTo,
  safetyProjection,
} from "../governance/safety-store.js";
/** Session authority only. Never copied by catalog handoff/fork/import. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  GOOGLE_OPERATIONS,
  GOOGLE_SESSION_ALLOWANCE_LIMITS,
  type GoogleOperation,
} from "@schlessera/brain-common/internal/google-operations";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import { leaseLapsed } from "./host-lease.js";

const id = z.string().min(1).max(2048);
const contextSchema = z.strictObject({
  sessionId: id,
  principalId: id,
  brainId: id,
  accountIdentity: id,
  hostEpoch: id,
  policyHash: id,
  now: z.number().int().nonnegative(),
  tainted: z.boolean(),
  authorized: z.boolean(),
});
export type GoogleAllowanceContext = z.infer<typeof contextSchema>;
export interface GoogleAllowanceRow {
  session_id: string;
  principal_id: string;
  brain_id: string;
  account_identity: string;
  operation: GoogleOperation;
  entity: string;
  host_epoch: string;
  policy_hash: string;
  granted_card_id: string;
  granted_at: number;
  expires_at: number;
  remaining_items: number;
}
const scope = (c: GoogleAllowanceContext) =>
  [c.sessionId, c.principalId, c.brainId, c.accountIdentity] as const;
const where = "session_id=? AND principal_id=? AND brain_id=? AND account_identity=?";
const liveWhere = `${where} AND host_epoch=? AND policy_hash=? AND expires_at>?`;
function read(db: Database, raw: GoogleAllowanceContext): GoogleAllowanceRow[] {
  const c = contextSchema.parse(raw);
  if (!c.tainted || !c.authorized) return [];
  assertLive(db, [["session", c.sessionId]]);
  return db
    .query<GoogleAllowanceRow, (string | number)[]>(
      `SELECT * FROM google_session_allowances WHERE ${liveWhere}`,
    )
    .all(...scope(c), c.hostEpoch, c.policyHash, c.now);
}
function currentPrincipal(db: Database, c: GoogleAllowanceContext): boolean {
  return (
    c.authorized &&
    !!db
      .query(`SELECT 1 FROM principals WHERE id=? AND kind IN ('owner','ambient')
    AND revoked_at IS NULL AND expires_at>?`)
      .get(c.principalId, Date.now())
  );
}
export const url = import.meta.url;
export function setup(db: Database) {
  /**
   * Answers how many of this host's allowances a policy change it sees voids (#5604 item 66): those granted under
   * another full policy hash. The host logs them once the procedure's transaction committed (#5604 item 72).
   */
  const reconcile = (raw: GoogleAllowanceContext): number => {
    const c = contextSchema.parse(raw);
    const { voided } = db
      .query(
        "SELECT COUNT(*) AS voided FROM google_session_allowances WHERE brain_id=? AND host_epoch=? AND policy_hash<>?",
      )
      .get(c.brainId, c.hostEpoch, c.policyHash) as { voided: number };
    // Remove invalid authority; migration 113 also catches unobserved durable normal intervals. Another host's
    // allowances go only once its lease lapsed at `now`, or it never had one (#5604 item 30): a running host checks
    // its own, and none of them can admit this host's writes.
    db.query(`DELETE FROM google_session_allowances WHERE brain_id=? AND ((host_epoch=? AND (policy_hash<>? OR expires_at<=?
      OR (principal_id=? AND ?=0) OR (session_id=? AND ?=0))) OR (host_epoch<>? AND ${leaseLapsed("host_epoch")}))`).run(
      c.brainId,
      c.hostEpoch,
      c.policyHash,
      c.now,
      c.principalId,
      +c.authorized,
      c.sessionId,
      +c.tainted,
      c.hostEpoch,
      c.now,
    );
    return voided;
  };
  return {
    /** Host start: another host's allowances go only once its lease lapsed at `now`, or it never had one (#5604). */
    clearOldEpochs: (epoch: string, now: number = Date.now()): void => {
      id.parse(epoch);
      z.number().int().nonnegative().parse(now);
      db.query(
        `DELETE FROM google_session_allowances WHERE host_epoch<>? AND ${leaseLapsed("host_epoch")}`,
      ).run(epoch, now);
    },
    /** Answers how many allowances a policy change this host saw voided, for the host to log (#5604 item 72). */
    reconcile: (c: GoogleAllowanceContext): number =>
      db.transaction(() => reconcile(c)).immediate(),
    /** Answers how many allowances a policy change this host saw voided, for the host to log (#5604 item 72). */
    grant: (
      raw: GoogleAllowanceContext,
      operation: GoogleOperation,
      entities: string[],
      cardId: string,
    ): number => {
      let voided = 0;
      db.transaction(() => {
        const c = contextSchema.parse(raw);
        z.enum(GOOGLE_OPERATIONS).parse(operation);
        z.array(id).min(1).max(100).parse(entities);
        id.parse(cardId);
        voided = reconcile(c);
        if (
          !currentPrincipal(db, c) ||
          !c.tainted ||
          safetyProjection(db, null, c.sessionId).restriction === "normal"
        )
          throw new Error("Google allowance requires current tainted owner authority");
        assertLive(db, [["session", c.sessionId]]);
        for (const entity of new Set(entities))
          db.query(`INSERT INTO google_session_allowances
        (session_id,principal_id,brain_id,account_identity,operation,entity,host_epoch,policy_hash,granted_card_id,granted_at,expires_at,remaining_items)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,principal_id,brain_id,account_identity,operation,entity)
        DO UPDATE SET host_epoch=excluded.host_epoch,policy_hash=excluded.policy_hash,granted_card_id=excluded.granted_card_id,
          granted_at=excluded.granted_at,expires_at=excluded.expires_at,remaining_items=excluded.remaining_items`).run(
            ...scope(c),
            operation,
            entity,
            c.hostEpoch,
            c.policyHash,
            cardId,
            c.now,
            c.now + GOOGLE_SESSION_ALLOWANCE_LIMITS.lifetimeMs,
            GOOGLE_SESSION_ALLOWANCE_LIMITS.items,
          );
      }).immediate();
      return voided;
    },
    /** The rows reserved, and how many allowances a policy change this host saw voided (#5604 item 72). */
    reserve: (
      c: GoogleAllowanceContext,
      operation: GoogleOperation,
      entities: string[],
      items: number,
    ): { rows: GoogleAllowanceRow[]; voided: number } => {
      let voided = 0;
      const rows = db
        .transaction(() => {
          voided = reconcile(c);
          if (!currentPrincipal(db, c))
            throw new Error("Google allowance principal is no longer current");
          z.number().int().min(1).max(GOOGLE_SESSION_ALLOWANCE_LIMITS.items).parse(items);
          z.enum(GOOGLE_OPERATIONS).parse(operation);
          z.array(id).min(1).max(100).parse(entities);
          const rows = read(db, c).filter(
            (row) => row.operation === operation && entities.includes(row.entity),
          );
          if (
            new Set(rows.map((row) => row.entity)).size !== new Set(entities).size ||
            rows.some((row) => row.remaining_items < items)
          )
            throw new Error("Google session allowance expired, revoked or exhausted");
          for (const cardId of new Set(rows.map((row) => row.granted_card_id)))
            db.query(`UPDATE google_session_allowances SET remaining_items=remaining_items-?
        WHERE session_id=? AND principal_id=? AND brain_id=? AND granted_card_id=?`).run(
              items,
              c.sessionId,
              c.principalId,
              c.brainId,
              cardId,
            );
          // Conservative charge: a later refusal or uncertain dispatch never refunds it.
          return rows;
        })
        .immediate();
      return { rows, voided };
    },
    revoke: (sessionId: string, principalId: string, brainId: string, cardId: string): boolean => {
      for (const value of [sessionId, principalId, brainId, cardId]) id.parse(value);
      return (
        db
          .query(
            `DELETE FROM google_session_allowances WHERE session_id=? AND principal_id=? AND brain_id=? AND granted_card_id=?`,
          )
          .run(sessionId, principalId, brainId, cardId).changes > 0
      );
    },
  };
}
/**
 * `report`: the brain logger (#5604 item 72). The allowances a policy change voids are logged on the host once their
 * write committed, as a structured line and through it, beside the read grants' voids; it also receives what a turn's
 * safety collection voids through the governance writer of this database (`reportGoogleAllowanceVoidsTo`).
 */
export function createGoogleAllowances(
  db: Database,
  writer?: SqliteWriter,
  report?: (message: string) => void,
) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  if (report) reportGoogleAllowanceVoidsTo(db, report);
  /** Logs what a committed procedure's policy change voided (#5604 items 66 and 72). */
  const voided = (brainId: string, count: number) =>
    logGoogleAllowanceVoids([{ cause: "policy_changed", brainId, voided: count }], report);
  // Shared by admission and owner HTTP listing while durable withdrawal retries.
  const withdrawnCards = new Set<string>();
  const visible = (rows: GoogleAllowanceRow[]) =>
    rows.filter((row) => !withdrawnCards.has(row.granted_card_id));
  return {
    read: (c: GoogleAllowanceContext) => visible(read(db, c)),
    withdraw: (cardId: string) => {
      id.parse(cardId);
      withdrawnCards.add(cardId);
      return () => {
        withdrawnCards.delete(cardId);
      };
    },
    clearOldEpochs: (epoch: string, now?: number) => call("clearOldEpochs", epoch, now),
    reconcile: async (c: GoogleAllowanceContext): Promise<void> =>
      voided(c.brainId, await call("reconcile", c)),
    grant: async (
      c: GoogleAllowanceContext,
      operation: GoogleOperation,
      entities: string[],
      cardId: string,
    ): Promise<void> => voided(c.brainId, await call("grant", c, operation, entities, cardId)),
    reserve: async (
      c: GoogleAllowanceContext,
      operation: GoogleOperation,
      entities: string[],
      items: number,
    ): Promise<GoogleAllowanceRow[]> => {
      const { rows, voided: count } = await call("reserve", c, operation, entities, items);
      voided(c.brainId, count);
      return rows;
    },
    revoke: (sessionId: string, principalId: string, brainId: string, cardId: string) =>
      call("revoke", sessionId, principalId, brainId, cardId),
    list: (
      sessionId: string,
      principalId: string,
      brainId: string,
      hostEpoch: string,
      policyHash: string,
      now: number,
    ) =>
      visible(
        db
          .query<
            GoogleAllowanceRow,
            (string | number)[]
          >(`SELECT * FROM google_session_allowances WHERE session_id=? AND principal_id=? AND brain_id=?
        AND host_epoch=? AND policy_hash=? AND expires_at>? ORDER BY granted_at,entity`)
          .all(sessionId, principalId, brainId, hostEpoch, policyHash, now),
      ),
  };
}
