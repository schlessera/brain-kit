import { Hono } from "hono";
import type { AppEnv } from "../app-env.js";
import type { Database } from "bun:sqlite";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { BackendRegistry } from "../agent/backend.js";
import { SESSION_NOT_FOUND, type SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ChatRetiredError } from "../ws/chat-lifecycle.js";
import { principalAccount } from "../middleware/account-partition.js";

/**
 * The caller's host-only retained histories: its own, and those another login
 * of its account started (#3963). This is `sameAccount` over each owner's
 * stored evidence, kept in SQL so the page stays one indexed range. Evidence
 * is consistent when its account is NULL, or 'owner' with no live row that
 * says otherwise; corrupt or contradictory evidence lists for nobody. The
 * caller's account comes from its own current row. Comparisons use IS, so no
 * NULL term can admit a row.
 */
const RETAINED_CONVERSATIONS = `SELECT d.id,d.created_at,d.generation FROM dialogue_owners d
  WHERE d.session_id IS NULL AND d.id>?3
  AND (d.principal_account IS NULL OR (d.principal_account IS 'owner'
    AND NOT EXISTS (SELECT 1 FROM principals p WHERE p.id=d.principal_id AND p.kind IS NOT 'owner')))
  AND (d.principal_id IS ?1 OR (?2 IS 'owner' AND (d.principal_account IS 'owner'
    OR EXISTS (SELECT 1 FROM principals p WHERE p.id=d.principal_id AND p.kind IS 'owner'))))
  ORDER BY d.id LIMIT 201`;

export function createSessionRoutes(deps: {
  registry: BackendRegistry;
  db: Database;
  googleReadAnswers?: (
    sessionId: string,
    principalId: string | undefined,
  ) => import("@schlessera/brain-ui-sdk/tool-contracts").GoogleReadAnswered[];
  prepareHistory?: (
    sessionId: string,
    messages: SessionHistoryMessage[],
  ) => SessionHistoryMessage[];
  /**
   * Settles once every catalog write submitted before it has settled: those
   * commit off the event loop (#2850), and both routes read what they wrote.
   */
  settled?: () => Promise<void>;
  /**
   * Whether this host labels pills (#1004). Off, stored labels from an
   * earlier run are not listed: nothing would refresh them.
   */
  labels?: boolean;
  /** Whether a chat identity is retired (#3230). A retired chat is absent from every list and read. */
  retired?: (target: { sessionId: string } | { ownerId: string }) => boolean;
  /**
   * Whether `principalId`'s account may read chat `sessionId` (#5939): `mayActOnSession`, the rule every message
   * acting on a session asks (#5931). Another account's chat is unlisted, names no listed chat's source, and reads
   * as an unknown one. Without it, every chat is read and listed for every caller.
   */
  owns?: (sessionId: string, principalId: string) => boolean;
}): Hono<AppEnv> {
  const { registry, db } = deps;
  const pending = new Map<AgentBackend, ReturnType<AgentBackend["listSessions"]>>();

  async function listSessions(backend: AgentBackend) {
    let work = pending.get(backend);
    if (!work) {
      work = Promise.resolve().then(() => backend.listSessions());
      pending.set(backend, work);
      const clear = () => {
        if (pending.get(backend) === work) pending.delete(backend);
      };
      void work.then(clear, clear);
    }
    // Backends have no cancellation API. Reuse unfinished work so retries
    // cannot pile up scans behind a stalled backend.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Session listing timed out")), 3_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function getStoredBackendId(sessionId: string): string | null {
    const row = db
      .query("SELECT backend_id AS backendId FROM sessions WHERE id = ?")
      .get(sessionId) as { backendId: string | null } | null;
    return row?.backendId ?? null;
  }

  /** One request's `owns`, read once per chat. A caller with no principal owns nothing. */
  function ownership(principalId: string | undefined): (sessionId: string) => boolean {
    const { owns } = deps;
    if (!owns) return () => true;
    const read = new Map<string, boolean>();
    return (sessionId) => {
      let mine = read.get(sessionId);
      if (mine === undefined)
        read.set(sessionId, (mine = principalId !== undefined && owns(sessionId, principalId)));
      return mine;
    };
  }

  function retainedPage(principalId: string | undefined, after: string) {
    if (!principalId) return {};
    const account = principalAccount(db, principalId);
    const query = db.query<
      { id: string; created_at: number; generation: number },
      [string, string | null, string]
    >(RETAINED_CONVERSATIONS);
    // Only a visible row may leave this route as a cursor. When a whole
    // batch is retired, advance the private SQL cursor and try again.
    for (;;) {
      const rows = query.all(principalId, account, after);
      const retainedConversations = rows
        .slice(0, 200)
        .filter((row) => !deps.retired?.({ ownerId: row.id }));
      if (rows.length <= 200) return { retainedConversations };
      const last = retainedConversations.at(-1);
      if (last) return { retainedConversations, retainedAfter: last.id };
      after = rows[199]!.id;
    }
  }

  return new Hono<AppEnv>()
    .get("/sessions", async (c) => {
      try {
        const include = c.req.query("includeRetainedConversations");
        const only = c.req.query("retainedOnly") === "true";
        const after = c.req.query("retainedAfter") ?? "";
        if (after && (after.length > 2048 || !include))
          return c.json({ error: "Invalid retained conversation cursor" }, 400);
        if (only) {
          if (include !== "true")
            return c.json({ error: "Expected includeRetainedConversations=true" }, 400);
          await deps.settled?.();
          return c.json({ sessions: [], ...retainedPage(c.get("principal")?.id, after) });
        }
        const backends = await registry.getBackends();
        await deps.settled?.();
        const principal = c.get("principal");
        const owned = ownership(principal?.id);
        // The catalog's accounting (total_cost_usd, num_turns) was write-only
        // for years on the default backend, whose listSessions hardcodes
        // zeros — merge the stored numbers in so the drawer's cost renders
        // from what the server actually recorded.
        const accounting = new Map(
          (
            db
              .query(
                "SELECT id, title, total_cost_usd AS cost, num_turns AS turns, handoff_from AS handoffFrom, handoff_from_turns AS handoffFromTurns, backend_id AS backendId, label FROM sessions",
              )
              .all() as Array<{
              id: string;
              title: string | null;
              cost: number | null;
              turns: number | null;
              handoffFrom: string | null;
              handoffFromTurns: number | null;
              backendId: string | null;
              label: string | null;
            }>
          ).map((r) => [r.id, r]),
        );
        const results = await Promise.allSettled(
          backends.map(async (backend) =>
            (await listSessions(backend)).map((session) => {
              const stored = accounting.get(session.id);
              return {
                ...session,
                ...(stored?.cost && session.totalCostUsd === 0
                  ? { totalCostUsd: stored.cost }
                  : {}),
                ...(stored?.turns && session.numTurns === 0 ? { numTurns: stored.turns } : {}),
                // The host's pill label (#1004); a backend never supplies one.
                ...(deps.labels && stored?.label ? { label: stored.label } : {}),
                backendId: backend.id,
              };
            }),
          ),
        );
        // Another account's chat is not listed (#5939).
        const listed = results
          .flatMap((result) => (result.status === "fulfilled" ? result.value : []))
          .filter((session) => !deps.retired?.({ sessionId: session.id }) && owned(session.id));
        // A restored installation advances generations even for a chat
        // this device has never opened. Only project metadata for the rows
        // already admitted by the same ownership and retirement checks.
        const generations =
          c.req.query("includeRetainedConversations") === "true"
            ? db.query<{ generation: number }, [string]>(
                "SELECT generation FROM dialogue_owners WHERE session_id=?",
              )
            : null;
        // A handoff destination names its source (#61). The title is the one
        // the source's own backend lists, else the catalog's first prompt.
        // Another account's source is named as an unknown one: no title or backend (#5939).
        const titles = new Map(listed.map((session) => [session.id, session.title]));
        const sessions = listed
          .map((listedSession) => {
            const session = generations
              ? { ...listedSession, generation: generations.get(listedSession.id)?.generation ?? 1 }
              : listedSession;
            const stored = accounting.get(session.id);
            const from = stored?.handoffFrom;
            if (!from) return session;
            const source = owned(from) ? accounting.get(from) : undefined;
            return {
              ...session,
              handoffFrom: {
                sessionId: from,
                title: titles.get(from) ?? source?.title ?? null,
                ...(source?.backendId ? { backendId: source.backendId } : {}),
                ...(typeof stored.handoffFromTurns === "number"
                  ? { afterTurns: stored.handoffFromTurns }
                  : {}),
              },
            };
          })
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        const unavailableBackends = results.flatMap((result, index) =>
          result.status === "rejected" ? [backends[index]!.id] : [],
        );
        return c.json({
          sessions,
          ...(include === "true" ? retainedPage(principal?.id, after) : {}),
          ...(unavailableBackends.length ? { unavailableBackends } : {}),
        });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : "Failed to list sessions" },
          500,
        );
      }
    })

    .get("/sessions/:id", async (c) => {
      const id = c.req.param("id");
      // Rechecked after every await: a chat retired mid-read publishes nothing (#3230).
      const gone = () => deps.retired?.({ sessionId: id }) === true;
      const absent = () =>
        c.json({ error: SESSION_NOT_FOUND, message: "This host has no such session." }, 404);
      try {
        await deps.settled?.();
        if (gone()) return absent();
        // Another account's chat reads as an unknown one, whose backend replays nothing (#5939): none of its
        // history, local exchanges or Google answers is read.
        if (!ownership(c.get("principal")?.id)(id))
          return c.json({
            id,
            messages: [],
            ...(deps.googleReadAnswers ? { googleReadAnswers: [] } : {}),
          });
        const backend = await registry.getBackendForSession(getStoredBackendId(id));
        const messages = await backend.getHistory(id);
        await deps.settled?.();
        if (gone()) return absent();
        return c.json({
          id,
          messages: deps.prepareHistory?.(id, messages) ?? messages,
          ...(deps.googleReadAnswers
            ? { googleReadAnswers: deps.googleReadAnswers(id, c.get("principal")?.id) }
            : {}),
        });
      } catch (err) {
        if (err instanceof ChatRetiredError || gone()) return absent();
        return c.json({ error: err instanceof Error ? err.message : "Failed to get session" }, 500);
      }
    });
}
