import { createRequire } from "node:module";
import { safetyCatalogCreated } from "../governance/safety-store.js";
import { openDialogue, appendDialogue, bindDialogue, closeDialogue } from "./dialogue-storage.js";
/**
 * Session catalog writes off the event loop (#2850). The hosted server's app
 * connection no longer commits the session row, accepted work, turn
 * boundaries, message sources, turn failures, the state room, Claude usage
 * accounting, handoff links, labels, local exchanges, retained retries or session costs itself: they commit on
 * the `ui.db` write worker at `synchronous=FULL`, in submission order with the
 * journal's, Activity's, governance, scope and budget writes. Each procedure
 * runs the statement or transaction that ran inline before. The catalog
 * (`session-catalog.ts`) answers its own synchronous reads from what it has
 * submitted until each write settles, and `settled()` holds the readers that
 * join history onto the committed rows.
 */
import type { Database } from "bun:sqlite";
import type {
  BillingMode,
  ClientChatMessage,
  LocalExchange,
  OutputSpeed,
  TurnFailure,
  MessageSource,
  PricingRoute,
  SharedFileMeta,
  StateRoomObservation,
  ContextSizeObservation,
  NetworkTurnTally,
  ThinkingLevel,
} from "@schlessera/brain-ui-sdk/protocol";

import {
  createActivityStore,
  priceUsage,
  type ActivityStore,
  type RollupPricing,
} from "../activity/store.js";
import { workerActivity, type ActivityWriteOptions } from "../activity/store-writes.js";
import { createModelPricing } from "../pricing/model-pricing.js";
import {
  allocateClaudeTitleUsage,
  reconcileClaudeUsage,
  type ClaudeUsageEvidence,
  type ClaudeUsageState,
} from "./claude-usage-accounting.js";
import { saveMessageSource, saveEffectiveThinkingLevel } from "./message-sources.js";
import { markLocalExchangesDelivered, saveLocalExchange } from "./local-exchanges.js";
import * as retries from "./retry-requests.js";
import * as work from "./session-work.js";
import { saveTurnFailure, type RecordedTurnFailure } from "./turn-failure-store.js";

function loadStandalonePricingConfig(): { brainPath: string; enabled: boolean; ttlMs: number } {
  const { resolveStandalonePricingConfig } = createRequire(import.meta.url)("../config/env.js") as {
    resolveStandalonePricingConfig(): { brainPath: string; enabled: boolean; ttlMs: number };
  };
  return resolveStandalonePricingConfig();
}

import { saveConversationEpoch, saveConversationTask } from "./conversation-storage.js";
import {
  assertLive,
  isRetired,
  recordChatCleanup,
  retireChat,
  type ChatStore,
  type ChatStoreOutcome,
  type RetireChatInput,
} from "./chat-lifecycle.js";
import { cleanChatStore, type HostChatStore } from "./chat-store-cleanup.js";
import { googleMarkUnreadable } from "../google/authority.js";
import {
  bindTurnEvents,
  recordGovernanceEvent,
  type GovernanceEventInput,
} from "../governance/events.js";
import { principalAccount } from "../middleware/account-partition.js";
import { pricingForSpeed } from "../pricing/fast-output.js";
export const url = import.meta.url;

/**
 * What a handoff destination inherits from its source (#5547, #5126), read
 * when the handoff starts (`handoffProvenance` in `./handoff-links.ts`):
 * content-free marks and note prints.
 */
export interface HandoffProvenance {
  /** The source's Google marks: each account (an empty one the host did not record) and since when. */
  readonly marks: readonly { readonly account: string; readonly markedAt: number }[];
  /** The source's Google note record, copied owned by no commit. */
  readonly prints: readonly {
    readonly kind: string;
    readonly key: string;
    readonly windows: Uint8Array | null;
    readonly recordedAt: number;
  }[];
}

export const UPSERT_SESSION_SQL = `INSERT INTO sessions (id, title, created_at, last_active_at, total_cost_usd, num_turns, provider_id, backend_id, output_speed)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(id) DO UPDATE SET
     output_speed = COALESCE(sessions.output_speed, excluded.output_speed),
     last_active_at = excluded.last_active_at,
     total_cost_usd = total_cost_usd + excluded.total_cost_usd,
     num_turns = num_turns + excluded.num_turns,
     provider_id = COALESCE(excluded.provider_id, provider_id),
     backend_id = COALESCE(excluded.backend_id, backend_id)`;

/** One `sessions` upsert, with its clock taken where it was submitted. */
export interface SessionRow {
  id: string;
  title: string;
  at: number;
  costUsd: number;
  turns: number;
  providerId: string | null;
  backendId: string | null;
  /** A new session's speed (#4310), stored in the same statement as its row; a stored speed never changes. */
  outputSpeed?: OutputSpeed | null;
  /**
   * The authenticated principal whose typed request created this session
   * (#3337). Bound only if this upsert creates the row; an existing session
   * (a legacy chat, a resume) never gains or changes an owner here.
   */
  ownerPrincipalId?: string | null;
  creatorTurnId?: string;
}

export interface ClaudeUsageContext {
  billingMode?: BillingMode;
  pricingRoute?: PricingRoute;
  principalId?: string;
  /** A fast session's usage is priced at its fast rate, never a standard one (#4310). */
  outputSpeed?: "fast";
}

/**
 * Where Claude usage accounting writes its title and unstreamed runs.
 * `activity` crosses to the worker (the app's Activity writer identity and
 * pricing table); `local` is an inline writer's own store and pricing.
 */
export interface SessionCatalogWriteOptions {
  activity?: ActivityWriteOptions;
  local?: () => { store: ActivityStore; pricing: RollupPricing };
}

/**
 * Claude usage reconciliation (`SessionCatalog.accountClaudeUsage`), in one
 * immediate transaction: the turn's claim, its title and unstreamed runs, the
 * session's cost and the reconciled state.
 */
export function accountClaudeUsage(
  db: Database,
  store: ActivityStore,
  catalogPricing: RollupPricing,
  sessionId: string,
  backendId: string,
  turnId: string,
  evidence: ClaudeUsageEvidence,
  resumed: boolean,
  context?: ClaudeUsageContext,
): void {
  const pricing = pricingForSpeed(catalogPricing, context?.outputSpeed);
  const run = () => {
    if (db.query("SELECT 1 FROM claude_usage_turns WHERE turn_id=?").get(turnId)) return;
    const row = db
      .query("SELECT state_json FROM claude_session_usage WHERE session_id=? AND backend_id=?")
      .get(sessionId, backendId) as { state_json: string } | null;
    const previous = row ? (JSON.parse(row.state_json) as ClaudeUsageState) : undefined;
    const result = reconcileClaudeUsage(
      previous,
      evidence.completed,
      evidence.cumulative,
      resumed,
      evidence.cumulativeCompleted,
    );
    const allocation = allocateClaudeTitleUsage(
      result.auxiliary,
      evidence.title,
      previous?.titleReceiptIds,
    );
    result.state.titleReceiptIds = allocation.seenIds;
    result.state.partial ||= allocation.partial;
    for (const [index, receipt] of allocation.title.entries()) {
      const cost =
        receipt.costUsd ??
        priceUsage(receipt.usage.perModel!, pricing, context?.pricingRoute)?.costUsd;
      const runId = `${turnId}:claude-title:${index}`,
        spanId = `${runId}:root`;
      store.startSpan({
        runId,
        spanId,
        sessionId,
        principalId: context?.principalId,
        kind: "turn",
        origin: "session",
        name: "Claude session title",
        attrs: { "brain.backend.id": backendId },
      });
      store.endSpan(spanId, {
        outcome: "success",
        usage: {
          inputTokens: receipt.usage.inputTokens,
          outputTokens: receipt.usage.outputTokens,
          cacheReadTokens: receipt.usage.cacheReadTokens,
          cacheCreationTokens: receipt.usage.cacheCreationTokens,
          ...(cost !== undefined ? { costUsd: cost } : {}),
        },
        attrs: {
          "brain.usage.source": receipt.source,
          "brain.usage.attribution": "title_helper",
          "brain.usage.receipt_id": receipt.receiptId,
          "brain.usage.coverage": "observed",
          "gen_ai.usage.per_model": receipt.usage.perModel!,
          ...(context?.billingMode ? { "brain.billing_mode": context.billingMode } : {}),
          ...(context?.pricingRoute ? { "brain.pricing_route": context.pricingRoute } : {}),
          ...(context?.outputSpeed ? { "brain.output_speed": context.outputSpeed } : {}),
        },
      });
      store.rollupRun(runId);
      if (cost !== undefined)
        db.query("UPDATE sessions SET total_cost_usd=total_cost_usd+? WHERE id=?").run(
          cost,
          sessionId,
        );
    }
    const auxiliaryCost = allocation.unattributed?.perModel
      ? priceUsage(allocation.unattributed.perModel, pricing, context?.pricingRoute)?.costUsd
      : undefined;
    // An independent run keeps main conversation/cache metrics clean.
    // Unavailable coverage remains visible as an unpriced run; this is
    // unstreamed usage, not a claim that a model was a title helper.
    if (allocation.unattributed || (result.state.partial && !previous?.partial)) {
      const runId = `${turnId}:claude-unstreamed`,
        spanId = `${runId}:root`;
      store.startSpan({
        runId,
        spanId,
        sessionId,
        principalId: context?.principalId,
        kind: "turn",
        origin: "session",
        name: "Unstreamed Claude usage",
        attrs: { "brain.backend.id": backendId },
      });
      store.endSpan(spanId, {
        outcome: "success",
        usage: allocation.unattributed
          ? {
              inputTokens: allocation.unattributed.inputTokens,
              outputTokens: allocation.unattributed.outputTokens,
              cacheReadTokens: allocation.unattributed.cacheReadTokens,
              cacheCreationTokens: allocation.unattributed.cacheCreationTokens,
              ...(auxiliaryCost !== undefined ? { costUsd: auxiliaryCost } : {}),
            }
          : undefined,
        attrs: {
          "brain.usage.source": "claude_session_cumulative_remainder",
          "brain.usage.attribution": "unattributed",
          ...(evidence.title
            ? { "brain.usage.title_evidence": JSON.stringify(evidence.title) }
            : {}),
          "brain.usage.coverage": result.state.partial ? "partial" : "observed",
          ...(allocation.unattributed?.perModel
            ? { "gen_ai.usage.per_model": allocation.unattributed.perModel }
            : {}),
          ...(allocation.unattributed && context?.billingMode
            ? { "brain.billing_mode": context.billingMode }
            : {}),
          ...(context?.outputSpeed ? { "brain.output_speed": context.outputSpeed } : {}),
          ...(context?.pricingRoute ? { "brain.pricing_route": context.pricingRoute } : {}),
          ...(evidence.reportedCostUsd !== undefined
            ? { "brain.usage.reported_session_cost_usd": evidence.reportedCostUsd }
            : {}),
        },
      });
      store.rollupRun(runId);
      if (auxiliaryCost !== undefined)
        db.query("UPDATE sessions SET total_cost_usd=total_cost_usd+? WHERE id=?").run(
          auxiliaryCost,
          sessionId,
        );
    }
    db.query(
      "INSERT INTO claude_session_usage VALUES (?,?,?) ON CONFLICT(session_id,backend_id) DO UPDATE SET state_json=excluded.state_json",
    ).run(sessionId, backendId, JSON.stringify(result.state));
    db.query("INSERT INTO claude_usage_turns VALUES (?,?,?)").run(turnId, sessionId, backendId);
  };
  if (db.inTransaction) run();
  else db.transaction(run).immediate();
}

/** Worker side: every procedure is one of the catalog's synchronous writers, run on the write connection. */
export function setup(db: Database, options: SessionCatalogWriteOptions = {}) {
  // Built on first use, as the catalog's own accounting was.
  let accounting: { store: ActivityStore; pricing: () => RollupPricing } | undefined;
  const account = () =>
    (accounting ??= (() => {
      if (options.local) {
        const { store, pricing } = options.local();
        return { store, pricing: () => pricing };
      }
      let standalone: RollupPricing | undefined;
      const fallback = () => (standalone ??= createModelPricing(loadStandalonePricingConfig()));
      if (!options.activity) {
        const pricing = fallback();
        return { store: createActivityStore(db, { pricing }), pricing: () => pricing };
      }
      const activity = workerActivity(db, options.activity);
      return { store: activity.store, pricing: activity.pricing ?? fallback };
    })());
  // Keep an invalidation even if its DELETE fails: later reservations must
  // never dispatch the obsolete row left behind. A successful new save resets
  // it, and so does the clear's own DELETE once it lands (#5449): procedures
  // run here in submission order, so no older row can be stored behind it.
  const invalidatedRetries = new Set<string>();
  // A retired chat's session accepts no new work, revision, retry, content or
  // projection (#3228). Every write here runs serialized with the retirement,
  // so the check and its write cannot straddle it. Accounting and clearing stay open.
  const live = (sessionId: string) => assertLive(db, [["session", sessionId]]);
  const upsertSessionRow = (row: SessionRow) => {
    const owner = row.ownerPrincipalId;
    if (!owner) {
      db.query(UPSERT_SESSION_SQL).run(
        row.id,
        row.title,
        row.at,
        row.at,
        row.costUsd,
        row.turns,
        row.providerId,
        row.backendId,
        row.outputSpeed ?? null,
      );
      return;
    }
    const created = !db.query("SELECT 1 FROM sessions WHERE id=?").get(row.id);
    db.query(UPSERT_SESSION_SQL).run(
      row.id,
      row.title,
      row.at,
      row.at,
      row.costUsd,
      row.turns,
      row.providerId,
      row.backendId,
      row.outputSpeed ?? null,
    );
    if (created) {
      // Its durable account from the creator's own row (#4138), deletion evidence once the login is pruned.
      db.query(
        "INSERT OR IGNORE INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES(?,?,?,?)",
      ).run(row.id, owner, principalAccount(db, owner), row.at);
      safetyCatalogCreated(db, row.id, owner, row.creatorTurnId);
    }
  };
  return {
    saveRetryRequest(
      sessionId: string,
      turnId: string,
      principalId: string,
      request: ClientChatMessage,
      prompt: string,
      failure: TurnFailure,
      sentAt?: number,
    ) {
      live(sessionId);
      retries.saveRetryRequest(
        db,
        sessionId,
        turnId,
        principalId,
        request,
        prompt,
        failure,
        sentAt,
      );
      invalidatedRetries.delete(sessionId);
    },
    clearRetryRequest(sessionId: string) {
      invalidatedRetries.add(sessionId);
      retries.clearRetryRequest(db, sessionId);
      invalidatedRetries.delete(sessionId);
    },
    /** Sessions the worker still holds invalidated: only those whose last clear failed (#5449). */
    retryInvalidations: () => invalidatedRetries.size,
    refuseRetry: (sessionId: string, requestId: string, principalId: string, message: string) =>
      retries.refuseRetry(db, sessionId, requestId, principalId, message),
    reserveRetry(
      sessionId: string,
      turnId: string,
      requestId: string,
      principalId: string,
      expectedPrompt?: string,
    ) {
      live(sessionId);
      if (invalidatedRetries.has(sessionId))
        return {
          receipt: retries.refuseRetry(
            db,
            sessionId,
            requestId,
            principalId,
            "The original request is unavailable or is no longer the latest turn.",
          ),
        };
      return retries.reserveRetry(db, sessionId, turnId, requestId, principalId, expectedPrompt);
    },
    releaseRetry(sessionId: string, requestId: string, original: retries.RetainedRetry) {
      live(sessionId);
      // Invalidated since: an accepted input moved the session on, so only the receipt is given back.
      retries.releaseRetry(db, sessionId, requestId, original, !invalidatedRetries.has(sessionId));
    },
    upsertSession(row: SessionRow) {
      live(row.id);
      if (!row.ownerPrincipalId) {
        upsertSessionRow(row);
        return;
      }
      db.transaction(() => {
        upsertSessionRow(row);
      }).immediate();
    },
    /**
     * Batches session_info persistence (session stub upsert, optional governance
     * turn binding, and optional effective thinking level) into one immediate
     * transaction (#6205).
     */
    commitSessionInfo(
      row: SessionRow,
      bindTurnId: string | null,
      thinking: { turnId: string; level: ThinkingLevel } | null,
    ): { bindError?: string; thinkingError?: string } {
      return db
        .transaction(() => {
          live(row.id);
          upsertSessionRow(row);
          let bindError: string | undefined;
          if (bindTurnId) {
            db.exec("SAVEPOINT session_info_bind");
            try {
              bindTurnEvents(db, bindTurnId, row.id);
              db.exec("RELEASE SAVEPOINT session_info_bind");
            } catch (error) {
              db.exec("ROLLBACK TO SAVEPOINT session_info_bind");
              db.exec("RELEASE SAVEPOINT session_info_bind");
              bindError = error instanceof Error ? error.message : String(error);
            }
          }
          let thinkingError: string | undefined;
          if (thinking) {
            db.exec("SAVEPOINT session_info_thinking");
            try {
              saveEffectiveThinkingLevel(db, row.id, thinking.turnId, thinking.level);
              db.exec("RELEASE SAVEPOINT session_info_thinking");
            } catch (error) {
              db.exec("ROLLBACK TO SAVEPOINT session_info_thinking");
              db.exec("RELEASE SAVEPOINT session_info_thinking");
              thinkingError = error instanceof Error ? error.message : String(error);
            }
          }
          return {
            ...(bindError ? { bindError } : {}),
            ...(thinkingError ? { thinkingError } : {}),
          };
        })
        .immediate();
    },
    /**
     * Batches terminal result persistence (session upsert, optional Claude usage
     * reconciliation, optional state room, and optional warning event) into one
     * immediate transaction (#6205).
     */
    commitTurnResult(
      row: SessionRow,
      claudeUsage: {
        backendId: string;
        turnId: string;
        evidence: ClaudeUsageEvidence;
        resumed: boolean;
        context?: ClaudeUsageContext;
      } | null,
      stateRoom: StateRoomObservation | null,
      stateRoomWarningEvent: GovernanceEventInput | null,
    ): {
      retired?: true;
      claudeUsageError?: string;
      stateRoomError?: string;
      warningError?: string;
    } {
      return db
        .transaction(() => {
          // A retired chat refuses session/state-room writes, but accounting and
          // governance observations stay open (#3228).
          const retired = isRetired(db, "session", row.id);
          if (!retired) {
            upsertSessionRow(row);
          }
          let claudeUsageError: string | undefined;
          if (claudeUsage) {
            db.exec("SAVEPOINT claude_usage");
            try {
              const { store, pricing } = account();
              accountClaudeUsage(
                db,
                store,
                pricing(),
                row.id,
                claudeUsage.backendId,
                claudeUsage.turnId,
                claudeUsage.evidence,
                claudeUsage.resumed,
                claudeUsage.context,
              );
              db.exec("RELEASE SAVEPOINT claude_usage");
            } catch (error) {
              db.exec("ROLLBACK TO SAVEPOINT claude_usage");
              db.exec("RELEASE SAVEPOINT claude_usage");
              claudeUsageError = error instanceof Error ? error.message : String(error);
            }
          }
          let stateRoomError: string | undefined;
          if (!retired && stateRoom) {
            db.exec("SAVEPOINT state_room");
            try {
              db.query(
                "INSERT INTO session_state_room (session_id, observation) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET observation = excluded.observation",
              ).run(row.id, JSON.stringify(stateRoom));
              db.exec("RELEASE SAVEPOINT state_room");
            } catch (error) {
              db.exec("ROLLBACK TO SAVEPOINT state_room");
              db.exec("RELEASE SAVEPOINT state_room");
              stateRoomError = error instanceof Error ? error.message : String(error);
            }
          }
          let warningError: string | undefined;
          if (stateRoomWarningEvent) {
            db.exec("SAVEPOINT state_room_warning");
            try {
              recordGovernanceEvent(db, stateRoomWarningEvent);
              db.exec("RELEASE SAVEPOINT state_room_warning");
            } catch (error) {
              db.exec("ROLLBACK TO SAVEPOINT state_room_warning");
              db.exec("RELEASE SAVEPOINT state_room_warning");
              warningError = error instanceof Error ? error.message : String(error);
            }
          }
          return {
            ...(retired ? { retired: true as const } : {}),
            ...(claudeUsageError ? { claudeUsageError } : {}),
            ...(stateRoomError ? { stateRoomError } : {}),
            ...(warningError ? { warningError } : {}),
          };
        })
        .immediate();
    },
    claudeUsage(
      sessionId: string,
      backendId: string,
      turnId: string,
      evidence: ClaudeUsageEvidence,
      resumed: boolean,
      context?: ClaudeUsageContext,
    ) {
      const { store, pricing } = account();
      accountClaudeUsage(
        db,
        store,
        pricing(),
        sessionId,
        backendId,
        turnId,
        evidence,
        resumed,
        context,
      );
    },
    stateRoom(sessionId: string, observation: StateRoomObservation) {
      live(sessionId);
      db.query(
        "INSERT INTO session_state_room (session_id, observation) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET observation = excluded.observation",
      ).run(sessionId, JSON.stringify(observation));
    },
    networkTurn(sessionId: string, tally: NetworkTurnTally, settled: boolean) {
      live(sessionId);
      db.query(
        `INSERT INTO session_network_turns (session_id, turn_id, tally, settled) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, turn_id) DO UPDATE SET tally = excluded.tally, settled = excluded.settled`,
      ).run(sessionId, tally.turnId, JSON.stringify(tally), settled ? 1 : 0);
    },
    /** The baseline is the first one written; a later turn never moves it (#5695). */
    contextSize(sessionId: string, observation: ContextSizeObservation) {
      live(sessionId);
      db.query(
        `INSERT INTO session_context_size (session_id, baseline_tokens, prompt_tokens, observed_at, cache_lifetime_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           baseline_tokens = COALESCE(session_context_size.baseline_tokens, excluded.baseline_tokens),
           prompt_tokens = excluded.prompt_tokens,
           observed_at = excluded.observed_at,
           cache_lifetime_ms = COALESCE(excluded.cache_lifetime_ms, session_context_size.cache_lifetime_ms)`,
      ).run(
        sessionId,
        observation.baselineTokens,
        observation.promptTokens,
        observation.observedAt,
        observation.cacheLifetimeMs ?? null,
      );
    },
    /** A session that started here before any request was observed: its first one is the baseline. */
    contextBaselinePending(sessionId: string) {
      live(sessionId);
      db.query(
        "INSERT INTO session_context_size (session_id) VALUES (?) ON CONFLICT(session_id) DO NOTHING",
      ).run(sessionId);
    },
    turnFailure: (sessionId: string, backendId: string, record: RecordedTurnFailure) => {
      live(sessionId);
      return saveTurnFailure(db, sessionId, backendId, record);
    },
    acceptWork: (
      sessionId: string,
      input: { revision: number; requestId: string | null; backendId: string | null; at: number },
    ) => {
      live(sessionId);
      return work.acceptWork(db, sessionId, input);
    },
    dispatchWork: (
      sessionId: string,
      input: { revision: number; turnId: string; backendId: string; startedAt: number },
    ) => {
      live(sessionId);
      return work.dispatchWork(db, sessionId, input);
    },
    turnBoundary: (sessionId: string, backendId: string, boundary: work.TurnBoundary) => {
      live(sessionId);
      return work.saveTurnBoundary(db, sessionId, backendId, boundary);
    },
    messageSource: (
      sessionId: string,
      text: string,
      source: MessageSource,
      effort:
        | {
            thinkingLevel?: ThinkingLevel;
            turnId: string;
            files?: SharedFileMeta[];
            attachmentFiles?: import("../attachments/context.js").MessageAttachment[];
            retried?: { offset: number; sentAt?: number };
          }
        | undefined,
      at: number,
    ) => {
      live(sessionId);
      return saveMessageSource(db, sessionId, text, source, effort, at);
    },
    effectiveThinkingLevel: (sessionId: string, turnId: string, level: ThinkingLevel) => {
      live(sessionId);
      return saveEffectiveThinkingLevel(db, sessionId, turnId, level);
    },
    // A stub that failed to persist leaves no row to update: that is not a
    // recorded link, and saying so keeps the caller's key fail-closed. The
    // destination holds what its summary may quote, so it carries what it
    // inherited from the source with the link, in one transaction: the
    // source's Google marks (#5547) and Google note record (#5126), so the note
    // rule knows what it may quote rather than treating its coverage as
    // unknown (#5612 item 19). Both come from the snapshot taken when the
    // handoff started, never the source's rows now: a source deleted before a
    // retry leaves the destination what it inherited (#5612 part A2's review
    // F3). A copied row belongs to no commit, and one the destination already
    // holds becomes shared, as `record` in `../google/note-prints.ts` makes
    // it: taking back a result of either chat never removes it (review F5).
    handoff(
      sessionId: string,
      handoffId: string,
      sourceSessionId: string,
      sourceTurns: number | null,
      inherited: HandoffProvenance,
    ) {
      live(sessionId);
      const print =
        db.query(`INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, ?, ?, ?, ?, NULL)
          ON CONFLICT(session_id, kind, key) DO UPDATE SET owner = NULL`);
      const mark = db.query(
        "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?) ON CONFLICT(session_id, account) DO NOTHING",
      );
      return db
        .transaction(() => {
          const linked =
            db
              .query(
                "UPDATE sessions SET handoff_from = ?, handoff_id = ?, handoff_from_turns = ? WHERE id = ? RETURNING id",
              )
              .get(sourceSessionId, handoffId, sourceTurns, sessionId) !== null;
          if (linked) {
            for (const row of inherited.prints)
              print.run(sessionId, row.kind, row.key, row.windows, row.recordedAt);
            for (const row of inherited.marks) mark.run(sessionId, row.account, row.markedAt);
          }
          return linked;
        })
        .immediate();
    },
    /**
     * A handoff destination whose link no write recorded and whose source's
     * provenance no snapshot holds any more (after a restart): it holds Google
     * data from an account the host did not record (#5612 part A2's review
     * F2), never none. Its note record then has no coverage: a gap.
     */
    inheritUnknown(sessionId: string, at: number) {
      live(sessionId);
      db.query(
        "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, '', ?) ON CONFLICT(session_id, account) DO NOTHING",
      ).run(sessionId, at);
      return true;
    },
    label(sessionId: string, label: string, source: string) {
      live(sessionId);
      db.query("UPDATE sessions SET label = ?, label_source = ? WHERE id = ?").run(
        label,
        source,
        sessionId,
      );
    },
    dialogueClose: (conversationId: string, principalId: string, epoch: number, partial: boolean) =>
      closeDialogue(db, conversationId, principalId, epoch, partial),
    dialogueOpen: (
      input: import("./dialogue-storage.js").DialogueOpen,
      activeEpochs?: ReadonlyMap<string, import("./dialogue-storage.js").ActiveDialogueEpoch>,
      pending?: readonly import("./dialogue-storage.js").PendingDialogueEpoch[],
    ) => openDialogue(db, input, activeEpochs, pending),
    dialogueAppend: (input: import("./dialogue-storage.js").DialogueAppend) =>
      appendDialogue(db, input),
    dialogueBind: (conversationId: string, principalId: string, sessionId: string) =>
      bindDialogue(db, conversationId, principalId, sessionId),
    conversationEpoch: (state: import("./conversation-storage.js").StoredConversationEpoch) =>
      saveConversationEpoch(db, state),
    // A Google disconnect's deletion whose mark cannot be read keeps the cause with its refusal (#5553 review F3),
    // as the `google_mark_unreadable` governance event the owner reads. The refusal stands if that record fails.
    retireChat: (input: RetireChatInput) =>
      retireChat(db, input, {
        unreadableMark: (mark) => {
          try {
            recordGovernanceEvent(
              db,
              googleMarkUnreadable("chat_deletion", mark.sessionId, mark.error, {
                turnId: null,
                actor: "user",
                profile: null,
              }),
            );
          } catch {
            /* The disconnect's answer still lists the chat as not deleted, and its WARN reports the partial end. */
          }
        },
      }),
    chatCleanup: (
      lifecycleId: string,
      store: ChatStore,
      outcome: Exclude<ChatStoreOutcome, "pending">,
      at: number,
    ) => recordChatCleanup(db, lifecycleId, store, outcome, at),
    chatStoreCleanup: (lifecycleId: string, store: HostChatStore, at: number) =>
      cleanChatStore(db, lifecycleId, store, at),
    conversationTask: (
      principalId: string,
      receipt: import("@schlessera/brain-ui-sdk/protocol").ConversationWorkReceipt,
      facts?: string,
    ) => saveConversationTask(db, principalId, receipt, facts),
    localExchange: (sessionId: string, exchange: LocalExchange, delivered: boolean, at: number) => {
      live(sessionId);
      return saveLocalExchange(db, sessionId, exchange, delivered, at);
    },
    exchangesDelivered: (sessionId: string, exchangeIds: string[], at: number) => {
      live(sessionId);
      return markLocalExchangesDelivered(db, sessionId, exchangeIds, at);
    },
    addCost(sessionId: string, costUsd: number) {
      db.query(
        "UPDATE sessions SET total_cost_usd = COALESCE(total_cost_usd, 0) + ? WHERE id = ?",
      ).run(costUsd, sessionId);
    },
  };
}
