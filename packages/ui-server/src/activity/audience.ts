/**
 * Who may read a run's Activity record (#5933): its spans, events, lifecycle,
 * rollup and the deltas that carry them.
 *
 * A run belongs to the account of the principal that started it, by the rule
 * a turn's live frames follow (#4594) and retained history follows (#3963):
 * the run's own principal, and every login the host's account rule puts in
 * its account. The rule itself is not restated here; the WebSocket path asks
 * `WsHost.audience` and the REST path asks `sameAccount`, the rule the
 * catalog's `dialogueAudience` is.
 *
 * A run no record attributes to a principal (no root, rollup or accepted
 * turn names one), or one a system principal started (a scheduled job, host
 * maintenance, a native stage's receipts), belongs to no account: it is host
 * material, and reaches the host's owner only. Who that is is the
 * host's own owner rule, the one the Google tools use (`googlePrincipalKind`,
 * `packages/ui-server/src/google/authority.ts`), which the caller injects:
 * an owner login in every auth mode, and the operator under `none` and
 * `tailscale`; never a proxy user, a delegated agent or a system principal.
 */
import type { Logger } from "@opentelemetry/api-logs";

import type { Principal, PrincipalKind } from "../db/principals.js";
import { leaveOut, type SkippedRow } from "../db/skipped-rows.js";
import { durableAccount, type AccountRecord } from "../middleware/account-partition.js";

/** Whose run it is: the principal that started it, and that principal's kind. */
export interface RunPrincipal {
  /** Null when no record of the run names one. */
  principalId: string | null;
  /**
   * The principal's kind: its row's, or once the row is pruned the one the
   * run's rollup kept (migration 012). Null when neither is known.
   */
  kind: PrincipalKind | null;
}

/** One connection's or one request's reader of the Activity record. */
export interface ActivityViewer {
  readonly principalId: string;
  /** Whether a run of `run` may reach this reader. */
  sees(run: RunPrincipal): boolean;
}

/**
 * A run no account holds: it has no principal, or a system principal started it.
 *
 * A turn's run is never host material only because a receipt beat its placement (#5948): no receipt of a run can be
 * recorded before the run is placed. A turn's lifecycle is created at its admission, before any recorder exists, and
 * its first write records the acceptance (`activity_turn_clients`) in the same transaction as the lifecycle row
 * (`createTurnLifecycle`, `packages/ui-server/src/activity/turn-lifecycle.ts`). A recorder writes its run's root span,
 * which names the turn's principal, before any other span or event of the run (`ensureRoot`, `createTurnRecorder`,
 * `packages/ui-server/src/activity/recorder.ts`), through one ordered write queue. Proven by
 * `packages/ui-server/tests/activity-pre-acceptance.test.ts`.
 */
function isHostMaterial(run: RunPrincipal): boolean {
  return run.principalId === null || run.kind === "system";
}

/** A run's principal with the durable account it is in, as `sameAccount` reads a record. */
type RunAccount = AccountRecord & { principalId: string; account: string | null };

/**
 * The account a run's principal is in, as a record keeps it (#3962): the
 * durable account its kind puts it in, so a later login of the same account
 * still reads the run after the principal's own row is pruned. A kind nobody
 * knows proves no account; the principal then matches only itself.
 */
function runAccount(run: RunPrincipal & { principalId: string }): RunAccount {
  return {
    principalId: run.principalId,
    account: run.kind ? durableAccount({ id: run.principalId, kind: run.kind } as Principal) : null,
  };
}

/**
 * Whether a principal is the host's owner, who alone reads host material and
 * the host-wide aggregates (#5933). It is the host's owner rule, the one the
 * Google tools use (`googlePrincipalKind(…) === "owner"`,
 * `packages/ui-server/src/google/authority.ts`), never `principal.kind`.
 */
export type HostOwner = (principal: Principal) => boolean;

/**
 * The reader `principal` is. `account` answers whether `principal` is in the
 * account of a run's principal, by the host's one account rule; `hostOwner`
 * whether it is the host's owner, asked each time it meets host material.
 */
export function activityViewer(
  principal: Principal,
  account: (run: RunAccount) => boolean,
  hostOwner: HostOwner,
): ActivityViewer {
  return {
    principalId: principal.id,
    sees(run) {
      if (isHostMaterial(run)) return hostOwner(principal);
      return account(runAccount(run as RunPrincipal & { principalId: string }));
    },
  };
}

/** A run no record names a principal for: host material (#5933). */
const UNPLACED_RUN: RunPrincipal = { principalId: null, kind: null };

/**
 * Whose run `runId` is, as `store` records it. A store without the read (one
 * written before #5933) places no run, so every run it holds is host material.
 */
export function runPrincipalOf(
  store: { runPrincipal?(runId: string): RunPrincipal },
  runId: string,
): RunPrincipal {
  return store.runPrincipal?.(runId) ?? UNPLACED_RUN;
}

/**
 * Whether a list may show `viewer` the run `runId`. A run whose own records
 * cannot say whose it is reaches nobody, not even the host's owner; it is
 * reported, and the list goes on with the others.
 */
export function listedTo(
  viewer: ActivityViewer,
  store: { runPrincipal?(runId: string): RunPrincipal },
  runId: string,
  skipped: SkippedRow,
): boolean {
  try {
    return viewer.sees(runPrincipalOf(store, runId));
  } catch (error) {
    leaveOut(error, skipped, { "run.id": runId });
    return false;
  }
}

/**
 * Whether `viewer` may be answered about the one run it named by its id. While
 * nothing establishes that it may, whatever the reason, the caller answers as
 * for a run that never existed (#5933), the host's owner included: any other
 * answer would tell a reader of another account that the run is there. The
 * host log says which run and why, never the stored value.
 */
export function answeredTo(
  viewer: ActivityViewer,
  store: { runPrincipal?(runId: string): RunPrincipal },
  runId: string,
  skipped: SkippedRow,
  log?: Pick<Logger, "emit">,
): boolean {
  try {
    return listedTo(viewer, store, runId, skipped);
  } catch (error) {
    log?.emit({
      severityText: "WARN",
      body: "run visibility unreadable; the run was answered as unknown",
      attributes: {
        "run.id": runId,
        "error.class": error instanceof Error ? error.name : "unknown",
      },
    });
    return false;
  }
}

/**
 * What a list may name for one reader, as data a SQL filter reads: a list
 * query takes a row only when its principal, with the kind the row's own
 * record gives it, is one of `principals`; a row of no principal only when
 * `host`; and every row when `every` (a store that places no run, read by a
 * reader who sees host material). Each row is decided by its own evidence,
 * so a row whose kind nobody kept hides only itself, never its principal's
 * other rows.
 */
export interface VisiblePrincipals {
  principals: Array<{ principalId: string; kind: PrincipalKind | null }>;
  host: boolean;
  every?: boolean;
}

/**
 * What `viewer` may list of the rows `store` records. A row whose principal
 * cannot be read is in no reader's list. A total passes `totalSince`, the start
 * of its window: such a row in there may be the reader's own, so the total
 * refuses rather than miss it.
 */
export function visiblePrincipals(
  viewer: ActivityViewer,
  store: {
    recordedPrincipals?(rows: "rollups" | "lifecycles", totalSince?: number): RunPrincipal[];
  },
  rows: "rollups" | "lifecycles",
  totalSince?: number,
): VisiblePrincipals {
  const host = viewer.sees(UNPLACED_RUN);
  if (!store.recordedPrincipals) return { principals: [], host, every: host };
  return {
    principals: store
      .recordedPrincipals(rows, totalSince)
      .filter(
        (run): run is RunPrincipal & { principalId: string } =>
          run.principalId !== null && viewer.sees(run),
      ),
    host,
  };
}

/**
 * Whose a list's row is, as SQL over that row: its principal, and the kind
 * its own record gives that principal. `recordedPrincipals` holds every such
 * pair a row can have.
 */
export interface RowPrincipal {
  id: string;
  kind: string;
}

/**
 * The SQL condition that keeps a row whose principal is `row` only when
 * `visible` admits that principal with that row's own kind, and the
 * parameters it binds, in order.
 */
export function visibleRows(
  row: RowPrincipal,
  visible: VisiblePrincipals,
): { sql: string; params: [number, string, number] } {
  return {
    sql: `(? = 1 OR EXISTS (SELECT 1 FROM json_each(?) v WHERE json_extract(v.value, '$[0]') = ${row.id} AND json_extract(v.value, '$[1]') IS ${row.kind}) OR (${row.id} IS NULL AND ? = 1))`,
    params: [
      visible.every ? 1 : 0,
      JSON.stringify(visible.principals.map((run) => [run.principalId, run.kind])),
      visible.host ? 1 : 0,
    ],
  };
}

/**
 * The reader of a subscription that brought no reader of its own: the runs
 * `principalId` itself started, and nothing else (#5933).
 */
export function ownRunsOnly(principalId: string): ActivityViewer {
  return { principalId, sees: (run) => run.principalId === principalId };
}
