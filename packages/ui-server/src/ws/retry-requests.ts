import type { Database } from "bun:sqlite";
import type {
  ClientChatMessage,
  ServerRetryReceipt,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/protocol";
import { clientChatMessageSchema } from "@schlessera/brain-ui-sdk/schemas";

export interface RetainedRetry {
  turnId: string;
  principalId: string;
  request: ClientChatMessage;
  failureMessage: string;
  prompt: string;
  /** When the original was first sent (#5692); absent when unknown, never the retry's time. */
  sentAt?: number;
}

/** What a reservation returns: its receipt, and once accepted the request it consumed. */
export interface ReservedRetry {
  receipt: ServerRetryReceipt;
  request?: ClientChatMessage;
  prompt?: string;
  /** The retained row as it was consumed, so a refused Retry-on can give it back (`releaseRetry`). */
  original?: RetainedRetry;
}

/** One eligible original per session. The next accepted input removes its bytes. */
export function saveRetryRequest(
  db: Database,
  sessionId: string,
  turnId: string,
  principalId: string,
  request: ClientChatMessage,
  prompt: string,
  failure: TurnFailure,
  sentAt?: number,
) {
  db.query(`INSERT INTO retry_requests (session_id, turn_id, principal_id, request_json, prompt, failure_message, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET turn_id=excluded.turn_id,
    principal_id=excluded.principal_id, request_json=excluded.request_json, prompt=excluded.prompt,
    failure_message=excluded.failure_message, sent_at=excluded.sent_at`).run(
    sessionId,
    turnId,
    principalId,
    JSON.stringify(request),
    prompt,
    failure.message,
    sentAt ?? null,
  );
}

export function clearRetryRequest(db: Database, sessionId: string) {
  db.query("DELETE FROM retry_requests WHERE session_id = ?").run(sessionId);
}

export function retained(db: Database, sessionId: string): RetainedRetry | null {
  const row = db
    .query(
      "SELECT turn_id, principal_id, request_json, prompt, failure_message, sent_at FROM retry_requests WHERE session_id = ?",
    )
    .get(sessionId) as {
    turn_id: string;
    principal_id: string;
    request_json: string;
    prompt: string;
    failure_message: string;
    sent_at: number | null;
  } | null;
  if (!row) return null;
  try {
    const parsed = clientChatMessageSchema.safeParse(JSON.parse(row.request_json));
    if (!parsed.success) return null;
    return {
      turnId: row.turn_id,
      principalId: row.principal_id,
      request: parsed.data,
      failureMessage: row.failure_message,
      prompt: row.prompt,
      ...(typeof row.sent_at === "number" && row.sent_at > 0 ? { sentAt: row.sent_at } : {}),
    };
  } catch {
    return null;
  }
}

/** Receipt identity is bound to the caller and session; no original prompt in status queries. */
export function retryReceipt(
  db: Database,
  sessionId: string,
  requestId: string,
  principalId: string,
): ServerRetryReceipt {
  const row = db
    .query(
      "SELECT state FROM retry_receipts WHERE session_id = ? AND request_id = ? AND principal_id = ?",
    )
    .get(sessionId, requestId, principalId) as { state: "accepted" | "refused" } | null;
  return { type: "retry_receipt", sessionId, requestId, state: row?.state ?? "unknown" };
}

/** Refusals also remain queryable if their immediate acknowledgement is lost. */
export function refuseRetry(
  db: Database,
  sessionId: string,
  requestId: string,
  principalId: string,
  message: string,
): ServerRetryReceipt {
  db.query(
    "INSERT OR IGNORE INTO retry_receipts (request_id, session_id, principal_id, state) VALUES (?, ?, ?, 'refused')",
  ).run(requestId, sessionId, principalId);
  const receipt = retryReceipt(db, sessionId, requestId, principalId);
  return receipt.state === "accepted" ? receipt : { ...receipt, state: "refused", message };
}

/** Persist receipt and consume eligibility atomically BEFORE dispatch. A duplicate never dispatches again. */
export function reserveRetry(
  db: Database,
  sessionId: string,
  failedTurnId: string,
  requestId: string,
  principalId: string,
  expectedPrompt?: string,
): ReservedRetry {
  return db
    .transaction(() => {
      const existing = retryReceipt(db, sessionId, requestId, principalId);
      if (existing.state !== "unknown") return { receipt: existing };
      // Reject collisions with another caller too, without revealing its receipt.
      if (db.query("SELECT 1 FROM retry_receipts WHERE request_id = ?").get(requestId)) {
        return {
          receipt: {
            ...existing,
            state: "refused" as const,
            message: "This retry request cannot be used.",
          },
        };
      }
      const original = retained(db, sessionId);
      // Durable fail-closed (#2850): an input accepted after the failure moved the
      // session's work on, even if its invalidation of this row did not commit.
      const work = db
        .query("SELECT turn_id FROM session_work WHERE session_id = ?")
        .get(sessionId) as { turn_id: string | null } | null;
      if (
        !original ||
        original.turnId !== failedTurnId ||
        original.principalId !== principalId ||
        (work && work.turn_id !== original.turnId)
      ) {
        return {
          receipt: refuseRetry(
            db,
            sessionId,
            requestId,
            principalId,
            "The original request is unavailable or is no longer the latest turn.",
          ),
        };
      }
      if (expectedPrompt !== undefined && original.prompt !== expectedPrompt)
        return {
          receipt: refuseRetry(
            db,
            sessionId,
            requestId,
            principalId,
            "The retained request changed while its attachments were checked.",
          ),
        };
      const request = { ...original.request, sessionId };
      db.query(
        "INSERT INTO retry_receipts (request_id, session_id, principal_id, state) VALUES (?, ?, ?, 'accepted')",
      ).run(requestId, sessionId, principalId);
      clearRetryRequest(db, sessionId);
      return {
        receipt: retryReceipt(db, sessionId, requestId, principalId),
        request,
        prompt: original.prompt,
        original,
      };
    })
    .immediate();
}

/**
 * Give back a reservation whose request never reached a turn (#5692): a Retry
 * on another profile whose destination was refused before it existed. Its
 * accepted receipt is removed, since nothing was dispatched under it, and the
 * retained request is stored again unless the session has retained or
 * accepted anything since, which keeps the newer state.
 */
export function releaseRetry(
  db: Database,
  sessionId: string,
  requestId: string,
  original: RetainedRetry,
  restore = true,
): void {
  db.transaction(() => {
    // Never dispatched: the key holds nothing, as a refused handoff's key holds `none`, so a Try again under it is safe.
    db.query(
      "DELETE FROM retry_receipts WHERE request_id = ? AND session_id = ? AND principal_id = ? AND state = 'accepted'",
    ).run(requestId, sessionId, original.principalId);
    const work = db
      .query("SELECT turn_id FROM session_work WHERE session_id = ?")
      .get(sessionId) as { turn_id: string | null } | null;
    if (!restore || (work && work.turn_id !== original.turnId)) return;
    db.query(
      `INSERT INTO retry_requests (session_id, turn_id, principal_id, request_json, prompt, failure_message, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`,
    ).run(
      sessionId,
      original.turnId,
      original.principalId,
      JSON.stringify(original.request),
      original.prompt,
      original.failureMessage,
      original.sentAt ?? null,
    );
  }).immediate();
}

/** Only the latest matching failure receives a handle; historical cards cannot resend. */
export function attachRetryRequest(
  db: Database,
  sessionId: string,
  messages: SessionHistoryMessage[],
): SessionHistoryMessage[] {
  const original = retained(db, sessionId);
  const last = messages.at(-1);
  if (
    !original ||
    last?.role !== "assistant" ||
    !last.failure ||
    last.failure.message !== original.failureMessage ||
    // A proven turn that is not the retained one is another failure with the same words (#5692).
    (last.turnId !== undefined && last.turnId !== original.turnId)
  )
    return messages;
  // A transcript may merge the request into one row with an earlier message (#5692): the replay then says which
  // text the host holds, so nothing else is shown as the request.
  const ask = messages.findLast((message) => message.role === "user");
  return [
    ...messages.slice(0, -1),
    {
      ...last,
      retryOfTurnId: original.turnId,
      ...(original.sentAt !== undefined ? { retrySentAt: original.sentAt } : {}),
      ...(ask && ask.content !== original.request.text ? { retryText: original.request.text } : {}),
    },
  ];
}
