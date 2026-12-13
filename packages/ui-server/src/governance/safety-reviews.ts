/** Host-only verdict persistence. The browser service stamps live authority;
 * this module mounts no route and never infers a human from a caller body. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  safetyReviewBodySchema as bodySchema,
  safetyHostReviewBodySchema as hostBodySchema,
  safetyGroupReviewBodySchema as groupBodySchema,
} from "@schlessera/brain-ui-sdk/internal/safety";
import { canonicalTrustHost } from "@schlessera/brain-common/internal/taint-trust";
import { isUsablePrincipal, resolvePrincipal, type Principal } from "../db/principals.js";
import { sameAccount } from "../middleware/account-partition.js";
import { assertLive, ChatRetiredError } from "../ws/chat-lifecycle.js";
import {
  advance as advanceSafetyRevision,
  safetyProjection,
  safetyScopeTurns,
  SafetyUnavailable,
  type SafetyProjection,
} from "./safety-store.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export type SafetyReviewBody = z.infer<typeof bodySchema>;
export type SafetyHostReviewBody = z.infer<typeof hostBodySchema>;
export type SafetyGroupReviewBody = z.infer<typeof groupBodySchema>;
/** A request accepted as one decision: one host (#5979) or one
 * (source, detector, turn) group (#6023). */
type GroupedBody = SafetyHostReviewBody | SafetyGroupReviewBody;
/** Stamped by the host after authority checks, never read from a browser body. */
export type SafetyReviewAuthority = Pick<
  Principal,
  "id" | "kind" | "authMethod" | "credentialId" | "createdAt" | "expiresAt"
> & { brainKey: string };
export interface SafetyReviewer {
  principalId: string;
  channel: "owner_history" | "owner_settings";
  /** Only the password-mode browser service supplies this host-owned epoch.
   * Legacy host-only storage callers do not establish human authority. */
  authority?: SafetyReviewAuthority;
}
export interface SafetyReviewReceipt {
  version: 1;
  requestId: string | null;
  operationId: string | null;
  session: SafetyReviewBody["session"];
  occurrenceId: string;
  stage: "prepared" | "verdict_committed" | "refused";
  verdict: "unresolved" | "committed";
  projection: SafetyProjection | null;
  reason: string | null;
}
interface RequestRow {
  id: string;
  operation_id: string;
  session_id: string;
  history_owner_id: string;
  generation: string;
  occurrence_id: string;
  principal_id: string;
  channel: string;
  body_hash: string;
  issued_at: number;
  expires_at: number;
  terminal_at: number | null;
  receipt: string;
}
const REQUEST_MS = 900000,
  RECEIPT_MS = 86400000,
  RECEIPT_BYTES = 262144;
function clock(now: () => number): number {
  const at = now();
  if (!Number.isSafeInteger(at) || at < 0 || at > Number.MAX_SAFE_INTEGER - RECEIPT_MS)
    throw new SafetyUnavailable("Invalid safety review clock");
  return at;
}
function reviewer(actor: SafetyReviewer): void {
  if (
    !id.safeParse(actor.principalId).success ||
    !["owner_history", "owner_settings"].includes(actor.channel)
  )
    throw new SafetyUnavailable("Invalid host reviewer");
}
function fingerprint(body: SafetyReviewBody | GroupedBody, actor: SafetyReviewer): string {
  // Schema parsing pins object/key order; semantically identical JSON retries
  // do not depend on the caller's property insertion order.
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(actor.authority ? { body, authority: actor.authority } : body))
    .digest("hex");
}
function authorized(db: Database, actor: SafetyReviewer, at: number): boolean {
  if (!actor.authority) return true;
  const current = resolvePrincipal(db, actor.principalId),
    epoch = actor.authority;
  return (
    /^[A-Za-z0-9_-]{22}$/.test(epoch.brainKey) &&
    !!current &&
    current.id === epoch.id &&
    current.kind === "owner" &&
    epoch.kind === "owner" &&
    ["password", "passkey"].includes(current.authMethod) &&
    current.authMethod === epoch.authMethod &&
    current.createdAt === epoch.createdAt &&
    current.expiresAt === epoch.expiresAt &&
    current.credentialId === epoch.credentialId &&
    isUsablePrincipal(current, at)
  );
}
function receipt(
  body: SafetyReviewBody,
  requestId: string | null,
  operationId: string | null,
  reason: string | null,
  projection: SafetyProjection | null,
  committed = false,
): SafetyReviewReceipt {
  return {
    version: 1,
    requestId,
    operationId,
    session: body.session,
    occurrenceId: body.occurrenceId,
    stage: committed ? "verdict_committed" : reason ? "refused" : "prepared",
    verdict: committed ? "committed" : "unresolved",
    projection,
    reason,
  };
}
/** Unknown/foreign identity never creates a session or reveals its projection.
 * A chat belongs to its account: any owner login reviews it (#3952), after
 * the login that wrote it is pruned too (#3962). */
export function safetyReviewTarget(
  db: Database,
  body: Pick<SafetyReviewBody, "session">,
  principalId: string,
): "retired" | "unavailable" | null {
  const s = db
    .query(
      `SELECT principal_id,principal_account FROM safety_sessions WHERE session_id=? AND history_owner_id=? AND generation=?`,
    )
    .get(body.session.sessionId, body.session.historyOwnerId, body.session.historyGeneration) as {
    principal_id: string | null;
    principal_account: string | null;
  } | null;
  if (
    !s ||
    !sameAccount(db, { principalId: s.principal_id, account: s.principal_account }, principalId)
  )
    return "unavailable";
  const canonical =
    (
      db
        .query("SELECT owner_id FROM dialogue_aliases WHERE id=?")
        .get(body.session.historyOwnerId) as { owner_id: string } | null
    )?.owner_id ?? body.session.historyOwnerId;
  try {
    assertLive(db, [
      ["session", body.session.sessionId],
      ["dialogue_owner", body.session.historyOwnerId],
      ["dialogue_owner", canonical],
    ]);
  } catch (error) {
    if (error instanceof ChatRetiredError) return "retired";
    throw error;
  }
  const owner = db
    .query("SELECT generation,principal_id,principal_account FROM dialogue_owners WHERE id=?")
    .get(canonical) as {
    generation: number;
    principal_id: string;
    principal_account: string | null;
  } | null;
  if (
    owner &&
    (String(owner.generation) !== body.session.historyGeneration ||
      !sameAccount(
        db,
        { principalId: owner.principal_id, account: owner.principal_account },
        principalId,
      ))
  )
    return "unavailable";
  return null;
}
export function eligible(
  db: Database,
  body: SafetyReviewBody,
  actor: SafetyReviewer,
): string | null {
  const r = db
    .query(`SELECT c.turn_id,c.principal_id,c.principal_account,c.generation,r.state,coalesce(json_extract(r.payload,'$.occurrence.admission.trusted'),json_extract(r.payload,'$.admission.trusted'),0) trusted,COALESCE((SELECT x.state FROM safety_records x
    WHERE x.occurrence_id=r.id AND x.kind='exposure' ORDER BY length(x.sequence) DESC,x.sequence DESC LIMIT 1),r.state) final_state
    FROM safety_records r JOIN safety_collections c ON c.id=r.collection_id
    WHERE r.id=? AND r.kind='occurrence'`)
    .get(body.occurrenceId) as {
    turn_id: string;
    principal_id: string | null;
    principal_account: string | null;
    generation: string;
    final_state: string;
    trusted: number;
  } | null;
  // The aggregate also includes adopted provisional collections. Use its
  // canonical membership; a direct session_id filter strands those events.
  if (
    !r ||
    !sameAccount(
      db,
      { principalId: r.principal_id, account: r.principal_account },
      actor.principalId,
    ) ||
    r.generation !== body.session.historyGeneration ||
    !safetyScopeTurns(db, null, body.session.sessionId).has(r.turn_id) ||
    db.query("SELECT 1 FROM safety_retired_turns WHERE turn_id=?").get(r.turn_id)
  )
    return "unavailable";
  if (r.trusted) return "already_resolved";
  if (db.query("SELECT 1 FROM safety_decisions WHERE occurrence_id=?").get(body.occurrenceId))
    return "already_resolved";
  return r.final_state === "finalized" ? null : "not_finalized";
}
/** Pruning cannot turn an expired handle into a fresh mutation: commit never
 * accepts an unknown ID. Retirement uses permanent lifecycle fences instead. */
function prune(db: Database, at: number): void {
  db.query(`DELETE FROM safety_review_requests WHERE
    (terminal_at IS NOT NULL AND terminal_at<=?) OR (terminal_at IS NULL AND expires_at<=?)`).run(
    at - RECEIPT_MS,
    at - RECEIPT_MS,
  );
}
export function prepareSafetyReview(
  db: Database,
  value: SafetyReviewBody,
  actor: SafetyReviewer,
  now: () => number = Date.now,
): SafetyReviewReceipt {
  const body = bodySchema.parse(value);
  reviewer(actor);
  return db
    .transaction(() => {
      // The writer queue and BEGIN IMMEDIATE may both wait. Time belongs to
      // this acquired transaction, never to submission on the app connection.
      const observedAt = clock(now);
      if (!authorized(db, actor, observedAt))
        return receipt(body, null, null, "unauthorized", null);
      const reason = safetyReviewTarget(db, body, actor.principalId);
      if (reason) return receipt(body, null, null, reason, null);
      prune(db, observedAt);
      const totals = db
        .query(`SELECT COUNT(*) n,COALESCE(SUM(reserved_bytes),0) bytes,
      COALESCE(SUM(terminal_at IS NULL AND expires_at>?),0) pending,
      COALESCE(SUM(principal_id=? AND terminal_at IS NULL AND expires_at>?),0) own FROM safety_review_requests`)
        .get(observedAt, actor.principalId, observedAt) as {
        n: number;
        bytes: number;
        pending: number;
        own: number;
      };
      if (
        totals.n >= 10000 ||
        totals.bytes + RECEIPT_BYTES > 16777216 ||
        totals.pending >= 256 ||
        totals.own >= 32
      )
        return receipt(body, null, null, "capacity", null);
      const requestId = crypto.randomUUID(),
        operationId = crypto.randomUUID();
      const projection = safetyProjection(db, null, body.session.sessionId);
      if (projection.restriction === "normal") {
        db.query(`DELETE FROM google_session_allowances WHERE session_id=? OR session_id IN
            (SELECT session_id FROM safety_sessions WHERE history_owner_id=? AND generation=?)`).run(
          body.session.sessionId,
          body.session.historyOwnerId,
          body.session.historyGeneration,
        );
      }
      const problem =
        eligible(db, body, actor) ??
        (projection.evidenceRevision !== body.expectedEvidenceRevision ? "stale_revision" : null);
      const at = clock(now);
      if (!authorized(db, actor, at)) return receipt(body, null, null, "unauthorized", null);
      const result = receipt(body, requestId, operationId, problem, problem ? null : projection);
      const json = JSON.stringify(result);
      if (Buffer.byteLength(json) > RECEIPT_BYTES)
        throw new SafetyUnavailable("Safety review receipt capacity");
      db.query("INSERT INTO safety_review_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        requestId,
        operationId,
        body.session.sessionId,
        body.session.historyOwnerId,
        body.session.historyGeneration,
        body.occurrenceId,
        actor.principalId,
        actor.channel,
        fingerprint(body, actor),
        at,
        at + REQUEST_MS,
        problem ? at : null,
        json,
        RECEIPT_BYTES,
      );
      return result;
    })
    .immediate();
}
export function commitSafetyReview(
  db: Database,
  requestId: string,
  value: SafetyReviewBody,
  actor: SafetyReviewer,
  locallyPending: boolean,
  locallyFailed: boolean = false,
  now: () => number = Date.now,
): SafetyReviewReceipt {
  const body = bodySchema.parse(value);
  id.parse(requestId);
  reviewer(actor);
  return db
    .transaction(() => {
      if (actor.authority && !authorized(db, actor, clock(now)))
        return receipt(body, requestId, null, "unauthorized", null);
      // Retirement and exact host ownership precede even successful receipt replay.
      const invalid = safetyReviewTarget(db, body, actor.principalId);
      if (invalid) return receipt(body, requestId, null, invalid, null);
      const row = db
        .query("SELECT * FROM safety_review_requests WHERE id=?")
        .get(requestId) as RequestRow | null;
      if (!row || row.principal_id !== actor.principalId || row.channel !== actor.channel)
        return receipt(body, requestId, null, "unavailable", null);
      if (row.body_hash !== fingerprint(body, actor))
        return receipt(body, requestId, row.operation_id, "request_conflict", null);
      // A combined handle cannot bypass publication through the individual HTTP
      // endpoint or another caller of this FULL worker procedure. Check on the
      // acquired write connection, before committing OR replaying its verdict.
      const publication = db
        .query(`SELECT proof,payload,receipt,brain_id,principal_id,authority
      FROM trust_settings_operations WHERE json_extract(payload,'$.safetyReview.requestId')=?`)
        .get(requestId) as {
        proof: string | null;
        payload: string;
        receipt: string;
        brain_id: string;
        principal_id: string;
        authority: string;
      } | null;
      if (publication) {
        const proof = publication.proof ? JSON.parse(publication.proof) : null;
        const rule = JSON.parse(publication.receipt),
          payload = JSON.parse(publication.payload);
        if (
          !proof ||
          rule.publication !== "proved" ||
          proof.operationId !== rule.operationId ||
          proof.reviewedBytesHash !== payload.proposedHash ||
          proof.brain !== publication.brain_id ||
          proof.principal !== actor.principalId ||
          publication.principal_id !== actor.principalId ||
          proof.authority !== publication.authority
        )
          return receipt(body, requestId, row.operation_id, "publication_unproven", null);
        // Refusal above is non-terminal: only THIS still-valid handle may finish
        // after the protected publisher durably records its own publication proof.
      }
      if (row.terminal_at !== null) {
        if (clock(now) >= row.terminal_at + RECEIPT_MS)
          return receipt(body, requestId, row.operation_id, "request_expired", null);
        return JSON.parse(row.receipt) as SafetyReviewReceipt;
      }
      let projection = safetyProjection(db, null, body.session.sessionId);
      if (projection.restriction === "normal") {
        db.query(`DELETE FROM google_session_allowances WHERE session_id=? OR session_id IN
            (SELECT session_id FROM safety_sessions WHERE history_owner_id=? AND generation=?)`).run(
          body.session.sessionId,
          body.session.historyOwnerId,
          body.session.historyGeneration,
        );
      }
      const eligibility = eligible(db, body, actor),
        at = clock(now);
      const reason = !authorized(db, actor, at)
        ? "unauthorized"
        : at < row.issued_at || at >= row.expires_at
          ? "request_expired"
          : (eligibility ??
            (locallyFailed ||
            projection.reasons.some((r) => r === "recording_failed" || r === "capacity")
              ? "recording_failed"
              : null) ??
            (locallyPending || projection.pendingCount ? "recording_pending" : null) ??
            (projection.evidenceRevision !== body.expectedEvidenceRevision
              ? "stale_revision"
              : null));
      if (!reason) {
        // Each occurrence prepaid this one decision's row/bytes. No capacity
        // check can consume that reserve and prevent reviewing a retained event.
        db.query("INSERT INTO safety_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
          crypto.randomUUID(),
          body.occurrenceId,
          body.session.sessionId,
          body.session.historyOwnerId,
          body.session.historyGeneration,
          advanceSafetyRevision(db),
          actor.principalId,
          requestId,
          at,
          "safe",
          actor.channel,
        );
        projection = safetyProjection(db, null, body.session.sessionId);
        if (projection.restriction === "normal") {
          db.query(`DELETE FROM google_session_allowances WHERE session_id=? OR session_id IN
            (SELECT session_id FROM safety_sessions WHERE history_owner_id=? AND generation=?)`).run(
            body.session.sessionId,
            body.session.historyOwnerId,
            body.session.historyGeneration,
          );
        }
      }
      const result = receipt(
        body,
        requestId,
        row.operation_id,
        reason,
        reason ? null : projection,
        !reason,
      );
      const json = JSON.stringify(result);
      if (Buffer.byteLength(json) > RECEIPT_BYTES)
        throw new SafetyUnavailable("Safety review receipt capacity");
      // Receipt retention starts when the terminal result is stored, including
      // the projection work after a decision. A clock correction cannot shorten it.
      db.query("UPDATE safety_review_requests SET terminal_at=?,receipt=? WHERE id=?").run(
        Math.max(at, clock(now)),
        json,
        requestId,
      );
      return result;
    })
    .immediate();
}

// ---- One group's named inputs as one decision (#5979, #6023) ----
// The individual review above stays one input per request. This request names
// one group, either one host (#5979) or one (source, detector, turn) group
// (#6023), and the exact inputs the owner was shown for it; its commit records
// one decision covering all of them, or nothing. Every decision row it writes
// carries this request's ID; no input it does not name is ever covered.

export interface SafetyHostReviewReceipt {
  version: 1;
  requestId: string | null;
  operationId: string | null;
  session: SafetyHostReviewBody["session"];
  host: string;
  occurrenceIds: string[];
  stage: "prepared" | "verdict_committed" | "refused";
  verdict: "unresolved" | "committed";
  projection: SafetyProjection | null;
  reason: string | null;
}
export type SafetyGroupReviewReceipt = Omit<SafetyHostReviewReceipt, "host"> & {
  group: SafetyGroupReviewBody["group"];
};
type GroupedReceipt = SafetyHostReviewReceipt | SafetyGroupReviewReceipt;
function hostReceipt(
  body: GroupedBody,
  requestId: string | null,
  operationId: string | null,
  reason: string | null,
  projection: SafetyProjection | null,
  committed = false,
): GroupedReceipt {
  return {
    version: 1,
    requestId,
    operationId,
    session: body.session,
    ...("host" in body ? { host: body.host } : { group: body.group }),
    occurrenceIds: body.occurrenceIds,
    stage: committed ? "verdict_committed" : reason ? "refused" : "prepared",
    verdict: committed ? "committed" : "unresolved",
    projection,
    reason,
  };
}
/** The canonical host of an input's host-verified provenance: a web origin the
 * host transport attested or a tunnel the host proxy labelled. Scheme and port
 * never split a host. Null when the host server holds no such record. */
export function verifiedInputHost(db: Database, occurrenceId: string): string | null {
  const row = db
    .query("SELECT payload,detector FROM safety_records WHERE id=? AND kind='occurrence'")
    .get(occurrenceId) as { payload: string; detector: string | null } | null;
  if (row?.detector !== "proxy_input") return null;
  let provenance: Record<string, unknown> | null | undefined;
  try {
    const payload = JSON.parse(row.payload);
    provenance = payload?.occurrence?.provenance ?? payload?.provenance;
  } catch {
    return null;
  }
  const address =
    provenance?.kind === "web_origin" && provenance.verifiedBy === "host_transport"
      ? (provenance.origin as { host?: unknown } | undefined)?.host
      : provenance?.kind === "tunnel_authority" && provenance.verifiedBy === "host_proxy"
        ? (provenance.authority as { host?: unknown } | undefined)?.host
        : null;
  if (typeof address !== "string") return null;
  try {
    // Selectors bracket IPv6; a transport identity may be bare.
    return canonicalTrustHost(
      address.includes(":") && !address.startsWith("[") ? `[${address}]` : address,
    );
  } catch {
    return null;
  }
}
/** The (source, detector, turn) an input's safety read reports, from the host's
 * own record: a missing source reads as `legacy_unknown` there too. */
function inputGroup(db: Database, occurrenceId: string): string | null {
  const r = db
    .query(`SELECT COALESCE(r.source,'legacy_unknown') source,r.detector,c.turn_id
    FROM safety_records r JOIN safety_collections c ON c.id=r.collection_id
    WHERE r.id=? AND r.kind='occurrence'`)
    .get(occurrenceId) as { source: string; detector: string | null; turn_id: string } | null;
  return r && JSON.stringify([r.source, r.detector, r.turn_id]);
}
/** Every named input must qualify, or the whole request is refused. */
export function hostEligible(
  db: Database,
  body: GroupedBody,
  actor: SafetyReviewer,
): string | null {
  let group: string | null = null;
  for (const occurrenceId of body.occurrenceIds) {
    const problem = eligible(
      db,
      {
        version: 1,
        session: body.session,
        occurrenceId,
        expectedEvidenceRevision: body.expectedEvidenceRevision,
        verdict: "safe",
      },
      actor,
    );
    if (problem) return problem;
    if (!("host" in body)) {
      // The host derives the group from its records; the request names none.
      const own = inputGroup(db, occurrenceId);
      if (own === null) return "unavailable";
      group ??= own;
      if (own !== group) return "group_mismatch";
      continue;
    }
    const host = verifiedInputHost(db, occurrenceId);
    if (host === null) return "provenance_unavailable";
    if (host !== body.host) return "host_mismatch";
  }
  return null;
}
/** The host a "Save rule" derives its selector from (#5985): an input of this
 * session and generation, of the caller's account, with host-verified
 * provenance. Unlike a verdict it may be unresolved, open or undeliverable. */
export function hostRuleSource(
  db: Database,
  session: SafetyHostReviewBody["session"],
  occurrenceId: string,
  actor: SafetyReviewer,
): string | null {
  const r = db
    .query(`SELECT c.turn_id,c.principal_id,c.principal_account,c.generation
    FROM safety_records r JOIN safety_collections c ON c.id=r.collection_id
    WHERE r.id=? AND r.kind='occurrence'`)
    .get(occurrenceId) as {
    turn_id: string;
    principal_id: string | null;
    principal_account: string | null;
    generation: string;
  } | null;
  if (
    !r ||
    !sameAccount(
      db,
      { principalId: r.principal_id, account: r.principal_account },
      actor.principalId,
    ) ||
    r.generation !== session.historyGeneration ||
    !safetyScopeTurns(db, null, session.sessionId).has(r.turn_id) ||
    db.query("SELECT 1 FROM safety_retired_turns WHERE turn_id=?").get(r.turn_id)
  )
    return null;
  return verifiedInputHost(db, occurrenceId);
}
function clearNormalAllowances(db: Database, session: SafetyHostReviewBody["session"]): void {
  db.query(`DELETE FROM google_session_allowances WHERE session_id=? OR session_id IN
      (SELECT session_id FROM safety_sessions WHERE history_owner_id=? AND generation=?)`).run(
    session.sessionId,
    session.historyOwnerId,
    session.historyGeneration,
  );
}
export function prepareHostSafetyReview(
  db: Database,
  value: SafetyHostReviewBody,
  actor: SafetyReviewer,
  now: () => number = Date.now,
): SafetyHostReviewReceipt {
  return prepareGrouped(db, hostBodySchema.parse(value), actor, now) as SafetyHostReviewReceipt;
}
/** One (source, detector, turn) group's named inputs as one decision (#6023). */
export function prepareGroupSafetyReview(
  db: Database,
  value: SafetyGroupReviewBody,
  actor: SafetyReviewer,
  now: () => number = Date.now,
): SafetyGroupReviewReceipt {
  return prepareGrouped(db, groupBodySchema.parse(value), actor, now) as SafetyGroupReviewReceipt;
}
/** `body` is already parsed by the exported caller. */
function prepareGrouped(
  db: Database,
  body: GroupedBody,
  actor: SafetyReviewer,
  now: () => number,
): GroupedReceipt {
  reviewer(actor);
  return db
    .transaction(() => {
      const observedAt = clock(now);
      if (!authorized(db, actor, observedAt))
        return hostReceipt(body, null, null, "unauthorized", null);
      const reason = safetyReviewTarget(db, body, actor.principalId);
      if (reason) return hostReceipt(body, null, null, reason, null);
      prune(db, observedAt);
      // One request reserves one receipt, in the same budget as individual reviews.
      const totals = db
        .query(`SELECT COUNT(*) n,COALESCE(SUM(reserved_bytes),0) bytes,
      COALESCE(SUM(terminal_at IS NULL AND expires_at>?),0) pending,
      COALESCE(SUM(principal_id=? AND terminal_at IS NULL AND expires_at>?),0) own FROM safety_review_requests`)
        .get(observedAt, actor.principalId, observedAt) as {
        n: number;
        bytes: number;
        pending: number;
        own: number;
      };
      if (
        totals.n >= 10000 ||
        totals.bytes + RECEIPT_BYTES > 16777216 ||
        totals.pending >= 256 ||
        totals.own >= 32
      )
        return hostReceipt(body, null, null, "capacity", null);
      const requestId = crypto.randomUUID(),
        operationId = crypto.randomUUID();
      const projection = safetyProjection(db, null, body.session.sessionId);
      if (projection.restriction === "normal") clearNormalAllowances(db, body.session);
      const problem =
        hostEligible(db, body, actor) ??
        (projection.evidenceRevision !== body.expectedEvidenceRevision ? "stale_revision" : null);
      const at = clock(now);
      if (!authorized(db, actor, at)) return hostReceipt(body, null, null, "unauthorized", null);
      const result = hostReceipt(
        body,
        requestId,
        operationId,
        problem,
        problem ? null : projection,
      );
      const json = JSON.stringify(result);
      if (Buffer.byteLength(json) > RECEIPT_BYTES)
        throw new SafetyUnavailable("Safety review receipt capacity");
      // The row keeps the first named input; the body hash binds all of them.
      db.query("INSERT INTO safety_review_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        requestId,
        operationId,
        body.session.sessionId,
        body.session.historyOwnerId,
        body.session.historyGeneration,
        body.occurrenceIds[0]!,
        actor.principalId,
        actor.channel,
        fingerprint(body, actor),
        at,
        at + REQUEST_MS,
        problem ? at : null,
        json,
        RECEIPT_BYTES,
      );
      return result;
    })
    .immediate();
}
export function commitHostSafetyReview(
  db: Database,
  requestId: string,
  value: SafetyHostReviewBody,
  actor: SafetyReviewer,
  locallyPending: boolean,
  locallyFailed: boolean = false,
  now: () => number = Date.now,
): SafetyHostReviewReceipt {
  const body = hostBodySchema.parse(value);
  return commitGrouped(
    db,
    requestId,
    body,
    actor,
    locallyPending,
    locallyFailed,
    now,
  ) as SafetyHostReviewReceipt;
}
/** Commits a (source, detector, turn) group's handle (#6023), all or nothing. */
export function commitGroupSafetyReview(
  db: Database,
  requestId: string,
  value: SafetyGroupReviewBody,
  actor: SafetyReviewer,
  locallyPending: boolean,
  locallyFailed: boolean = false,
  now: () => number = Date.now,
): SafetyGroupReviewReceipt {
  const body = groupBodySchema.parse(value);
  return commitGrouped(
    db,
    requestId,
    body,
    actor,
    locallyPending,
    locallyFailed,
    now,
  ) as SafetyGroupReviewReceipt;
}
function commitGrouped(
  db: Database,
  requestId: string,
  body: GroupedBody,
  actor: SafetyReviewer,
  locallyPending: boolean,
  locallyFailed: boolean,
  now: () => number,
): GroupedReceipt {
  id.parse(requestId);
  reviewer(actor);
  return db
    .transaction(() => {
      if (actor.authority && !authorized(db, actor, clock(now)))
        return hostReceipt(body, requestId, null, "unauthorized", null);
      const invalid = safetyReviewTarget(db, body, actor.principalId);
      if (invalid) return hostReceipt(body, requestId, null, invalid, null);
      const row = db
        .query("SELECT * FROM safety_review_requests WHERE id=?")
        .get(requestId) as RequestRow | null;
      if (!row || row.principal_id !== actor.principalId || row.channel !== actor.channel)
        return hostReceipt(body, requestId, null, "unavailable", null);
      // An individual handle never hashes equal to a host or group body, nor
      // any of them to another.
      if (row.body_hash !== fingerprint(body, actor))
        return hostReceipt(body, requestId, row.operation_id, "request_conflict", null);
      // A handle a "Save rule" bound (#5985) commits only after that rule's
      // durable publication proof, through this route or the combined one.
      const publication = db
        .query(`SELECT proof,payload,receipt,brain_id,principal_id,authority
      FROM trust_settings_operations WHERE json_extract(payload,'$.safetyReview.requestId')=?`)
        .get(requestId) as {
        proof: string | null;
        payload: string;
        receipt: string;
        brain_id: string;
        principal_id: string;
        authority: string;
      } | null;
      if (publication) {
        const proof = publication.proof ? JSON.parse(publication.proof) : null;
        const rule = JSON.parse(publication.receipt),
          payload = JSON.parse(publication.payload);
        if (
          !proof ||
          rule.publication !== "proved" ||
          proof.operationId !== rule.operationId ||
          proof.reviewedBytesHash !== payload.proposedHash ||
          proof.brain !== publication.brain_id ||
          proof.principal !== actor.principalId ||
          publication.principal_id !== actor.principalId ||
          proof.authority !== publication.authority
        )
          return hostReceipt(body, requestId, row.operation_id, "publication_unproven", null);
      }
      if (row.terminal_at !== null) {
        if (clock(now) >= row.terminal_at + RECEIPT_MS)
          return hostReceipt(body, requestId, row.operation_id, "request_expired", null);
        return JSON.parse(row.receipt) as GroupedReceipt;
      }
      let projection = safetyProjection(db, null, body.session.sessionId);
      if (projection.restriction === "normal") clearNormalAllowances(db, body.session);
      const eligibility = hostEligible(db, body, actor),
        at = clock(now);
      const reason = !authorized(db, actor, at)
        ? "unauthorized"
        : at < row.issued_at || at >= row.expires_at
          ? "request_expired"
          : (eligibility ??
            (locallyFailed ||
            projection.reasons.some((r) => r === "recording_failed" || r === "capacity")
              ? "recording_failed"
              : null) ??
            (locallyPending || projection.pendingCount ? "recording_pending" : null) ??
            (projection.evidenceRevision !== body.expectedEvidenceRevision
              ? "stale_revision"
              : null));
      if (!reason) {
        // All or nothing: every row commits in this transaction, or none does.
        for (const occurrenceId of body.occurrenceIds)
          db.query("INSERT INTO safety_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
            crypto.randomUUID(),
            occurrenceId,
            body.session.sessionId,
            body.session.historyOwnerId,
            body.session.historyGeneration,
            advanceSafetyRevision(db),
            actor.principalId,
            requestId,
            at,
            "safe",
            actor.channel,
          );
        projection = safetyProjection(db, null, body.session.sessionId);
        if (projection.restriction === "normal") clearNormalAllowances(db, body.session);
      }
      const result = hostReceipt(
        body,
        requestId,
        row.operation_id,
        reason,
        reason ? null : projection,
        !reason,
      );
      const json = JSON.stringify(result);
      if (Buffer.byteLength(json) > RECEIPT_BYTES)
        throw new SafetyUnavailable("Safety review receipt capacity");
      db.query("UPDATE safety_review_requests SET terminal_at=?,receipt=? WHERE id=?").run(
        Math.max(at, clock(now)),
        json,
        requestId,
      );
      return result;
    })
    .immediate();
}
